#!/usr/bin/env node
import 'dotenv/config';
import { Client } from 'ssh2';

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.split('=');
      opts[k.replace(/^--/, '')] = v ?? args[++i];
    }
  }
  return opts;
}

function range(startIp, count) {
  const parts = startIp.split('.').map((n) => parseInt(n, 10));
  const list = [];
  for (let i = 0; i < count; i++) {
    const p = parts.slice();
    p[3] = p[3] + i;
    list.push(p.join('.'));
  }
  return list;
}

function buildCommandsForHost(targetIp, options) {
  const cmds = [];

  if (String(options.netplan || '').toLowerCase() === 'true') {
    const iface = options.iface || 'ens160';
    const gateway = options.gateway || '192.168.1.1';
    const nameservers = (options.nameservers || '8.8.8.8,8.8.4.4')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const nsLines = nameservers.map((ns) => `          - ${ns}`).join('\\n');
    const yaml = [
      'network:',
      '  version: 2',
      '  renderer: networkd',
      '  ethernets:',
      `    ${iface}:`,
      '      dhcp4: false',
      '      addresses:',
      `        - ${targetIp}/24`,
      `      gateway4: ${gateway}`,
      '      nameservers:',
      '        addresses:',
      nsLines,
    ].join('\\n');
    cmds.push(`printf "${yaml}\n" | sudo tee /etc/netplan/01-netcfg.yaml >/dev/null`);
    cmds.push('sudo netplan apply');
  }

  // Update and upgrade first (non-interactive)
  cmds.push('sudo apt-get update -y');
  cmds.push('sudo apt-get upgrade -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold');

  // swapoff and fstab
  cmds.push('sudo swapoff -a');
  cmds.push("sudo sed -i '/\\bswap\\b/ s/^\\(.*\\)$/#\\1/' /etc/fstab");

  // kernel modules and sysctl
  cmds.push('printf "overlay\nbr_netfilter\n" | sudo tee /etc/modules-load.d/containerd.conf >/dev/null');
  cmds.push('sudo modprobe overlay || true');
  cmds.push('sudo modprobe br_netfilter || true');
  cmds.push('printf "net.bridge.bridge-nf-call-ip6tables = 1\\nnet.bridge.bridge-nf-call-iptables = 1\\nnet.ipv4.ip_forward = 1\\n" | sudo tee /etc/sysctl.d/kubernetes.conf >/dev/null');
  cmds.push('sudo sysctl --system');

  // prerequisites (non-interactive)
  cmds.push('sudo apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold curl gnupg2 software-properties-common apt-transport-https ca-certificates');

  // containerd
  cmds.push('sudo mkdir -p /etc/apt/keyrings');
  cmds.push('curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg');
  cmds.push('echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null');
  cmds.push('sudo apt-get update -y');
  cmds.push('sudo apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold containerd.io');
  cmds.push('sudo mkdir -p /etc/containerd');
  cmds.push('sudo sh -c "containerd config default > /etc/containerd/config.toml"');
  cmds.push("sudo sed -i 's/SystemdCgroup = false/SystemdCgroup = true/g' /etc/containerd/config.toml");
  cmds.push('sudo systemctl restart containerd');
  cmds.push('sudo systemctl enable containerd');

  // kube components
  cmds.push('sudo mkdir -p /etc/apt/keyrings');
  cmds.push('curl -fsSL https://pkgs.k8s.io/core:/stable:/v1.30/deb/Release.key | sudo gpg --dearmor -o /etc/apt/keyrings/kubernetes-apt-keyring.gpg');
  cmds.push('echo "deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/v1.30/deb/ /" | sudo tee /etc/apt/sources.list.d/kubernetes.list >/dev/null');
  cmds.push('sudo apt-get update -y');
  cmds.push('sudo apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold kubelet kubeadm kubectl');
  cmds.push('sudo apt-mark hold kubelet kubeadm kubectl');

  return cmds;
}

function execOverSsh(host, connConfig, commands) {
  const conn = new Client();
  const results = [];
  return new Promise((resolve, reject) => {
    conn.on('ready', () => {
      // discover private IP
      runCommand(conn, "hostname -I | awk '{print $1}'").then((ipOut) => {
        const discoveredIp = ipOut.stdout.trim();
        const runSeq = async () => {
          console.log(`\n===== BEGIN HOST ${host} (${discoveredIp || 'unknown'}) =====`);
          for (const cmd of commands) {
            console.log(`[${host}] $ ${cmd}`);
            const res = await runCommand(conn, elevateCommand(cmd, connConfig.password), (chunk, isErr) => {
              const line = chunk.toString();
              if (isErr) {
                process.stderr.write(`[${host}] ${line}`);
              } else {
                process.stdout.write(`[${host}] ${line}`);
              }
            });
            results.push({ cmd, ...res });
            if (res.code !== 0) {
              console.error(`[${host}] Command failed with code ${res.code}`);
              break;
            }
          }
          console.log(`===== END HOST ${host} =====\n`);
        };
        runSeq()
          .then(() => {
            conn.end();
            resolve({ host, discoveredIp, results });
          })
          .catch((err) => {
            conn.end();
            reject(err);
          });
      }).catch((err) => {
        conn.end();
        reject(err);
      });
    }).on('error', reject).connect({
      host,
      port: Number(connConfig.port || 22),
      username: connConfig.username,
      password: connConfig.password,
      privateKey: connConfig.privateKey,
      readyTimeout: 30000,
    });
  });
}

function elevateCommand(command, password) {
  if (!password) return command;
  const withoutSudo = command.replace(/\bsudo\s+/g, '');
  const nonInteractive = `export DEBIAN_FRONTEND=noninteractive; export NEEDRESTART_MODE=a; ${withoutSudo}`;
  const escaped = escapeSingleQuotes(nonInteractive);
  return `echo '${escapeSingleQuotes(password)}' | sudo -S -p '' bash -lc '${escaped}'`;
}

function escapeSingleQuotes(text) {
  return String(text).replace(/'/g, "'\\''");
}

function runCommand(conn, command, onChunk) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    conn.exec(command, { pty: true }, (err, stream) => {
      if (err) return resolve({ code: -1, stdout: '', stderr: String(err) });
      stream.on('close', (code) => resolve({ code, stdout, stderr }))
        .on('data', (data) => { stdout += data.toString(); onChunk && onChunk(data, false); })
        .stderr.on('data', (data) => { stderr += data.toString(); onChunk && onChunk(data, true); });
    });
  });
}

async function main() {
  const opts = parseArgs();
  const startIp = opts.startIp || process.env.START_IP;
  const count = Number(opts.count || process.env.COUNT || 5);
  const username = opts.user || process.env.SSH_USER || 'ubuntu';
  const password = opts.pass || process.env.SSH_PASS;
  const ipsCSV = opts.ips || process.env.IPS; // comma-separated list of IPs
  const usersCSV = opts.users || process.env.SSH_USERS; // comma-separated list of users
  const passesCSV = opts.passes || process.env.SSH_PASSES; // comma-separated list of passwords
  const keyPath = opts.key || process.env.SSH_KEY;
  const port = opts.port || process.env.SSH_PORT || 22;

  if (!ipsCSV && !startIp) {
    console.error('Provide --ips or --startIp');
    process.exit(1);
  }

  let privateKey;
  if (keyPath) {
    const fs = await import('fs');
    privateKey = fs.readFileSync(keyPath);
  }

  const hosts = ipsCSV
    ? String(ipsCSV).split(',').map((s) => s.trim()).filter(Boolean)
    : range(startIp, count);
  const usersArr = usersCSV ? usersCSV.split(',').map((s) => s.trim()) : [];
  const passesArr = passesCSV ? passesCSV.split(',').map((s) => s.trim()) : [];

  if (usersArr.length && usersArr.length !== hosts.length) {
    console.error('SSH_USERS length must match IPS length');
    process.exit(1);
  }
  if (passesArr.length && passesArr.length !== hosts.length) {
    console.error('SSH_PASSES length must match IPS length');
    process.exit(1);
  }

  if (!keyPath) {
    const missingCredIndex = hosts.findIndex((_, i) => {
      const p = passesArr.length ? passesArr[i] : password;
      return !p;
    });
    if (missingCredIndex !== -1) {
      console.error(`Missing password for host index ${missingCredIndex}. Provide SSH_PASSES[idx] or global SSH_PASS, or set SSH_KEY.`);
      process.exit(1);
    }
  }

  console.log(`Running sequentially on hosts: ${hosts.join(', ')}`);

  const results = [];
  for (let i = 0; i < hosts.length; i++) {
    const h = hosts[i];
    const perUser = usersArr.length ? usersArr[i] : username;
    const perPass = passesArr.length ? passesArr[i] : password;
    const connConfig = { username: perUser, password: perPass, privateKey, port };
    const perHostCmds = buildCommandsForHost(h, {
      netplan: opts.netplan || process.env.NETPLAN,
      iface: opts.iface || process.env.NETPLAN_IFACE,
      gateway: opts.gateway || process.env.NETPLAN_GATEWAY,
      nameservers: opts.nameservers || process.env.NETPLAN_NAMESERVERS,
    });
    try {
      const r = await execOverSsh(h, connConfig, perHostCmds);
      results.push({ host: h, ok: true, r });
    } catch (e) {
      results.push({ host: h, ok: false, error: String(e) });
      console.error(`[${h}] FAILED: ${String(e)}`);
    }
  }

  let failures = 0;
  for (const item of results) {
    if (!item.ok) {
      failures++;
      console.error(`Host ${item.host} FAILED: ${item.error}`);
      continue;
    }
    const { host, r } = item;
    const last = r.results[r.results.length - 1];
    const success = last && last.code === 0;
    console.log(`Host ${host} (${r.discoveredIp}) => ${success ? 'OK' : 'PARTIAL'}`);
  }

  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});


