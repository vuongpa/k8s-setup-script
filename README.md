## K8s multi-host setup via SSH

Automate provisioning of multiple Ubuntu VMs for Kubernetes prerequisites using SSH.

### Files
- `setup-k8s-ssh.js`: main script
- `package.json`: scripts and dependencies
- `.env` (optional): environment variables

### Requirements
- Node.js 18+
- Network access from your machine to target hosts on SSH port

### Install
```bash
cd K8S/setup
npm i
```

### Environment variables
- `IPS`: comma-separated IP list, e.g. `192.168.1.48,192.168.1.49,...`
- `START_IP`: starting IP for range (used if `IPS` not set)
- `COUNT`: number of hosts when using `START_IP` (default: 5)
- `SSH_USERS`: comma-separated users per host (fallback: `SSH_USER` or `ubuntu`)
- `SSH_PASSES`: comma-separated passwords per host (fallback: `SSH_PASS`)
- `SSH_KEY`: path to private key (if provided, passwords are optional)
- `SSH_PORT`: SSH port (default: 22)
- `NETPLAN`: `true` to apply netplan per host (default: false)
- `NETPLAN_IFACE`: interface name (default: `ens160`)
- `NETPLAN_GATEWAY`: default gateway (default: `192.168.1.1`)
- `NETPLAN_NAMESERVERS`: comma-separated DNS, default `8.8.8.8,8.8.4.4`

Place them in `.env` or export inline.

### What the script does (per host)
1. Optional: write `/etc/netplan/01-netcfg.yaml` with the host IP and apply `netplan`
2. `apt-get update` and non-interactive `apt-get upgrade`
3. Disable swap and comment swap in `/etc/fstab`
4. Configure kernel modules and sysctl for Kubernetes networking
5. Install containerd and enable `SystemdCgroup = true`
6. Add Kubernetes apt repo, install `kubelet kubeadm kubectl`, and hold versions

All steps run non-interactively and are streamed live with `[host]` prefixes.

### Run
Using `.env` automatically (dotenv):
```bash
npm run setup
# or
npm run setup:env
```

Inline (per-host users/passwords):
```bash
IPS=192.168.1.48,192.168.1.49,192.168.1.50 \
SSH_USERS=ubuntu,root,ubuntu \
SSH_PASSES=pass1,rootpass,pass3 \
node setup-k8s-ssh.js
```

Using key auth (no passwords needed):
```bash
IPS=192.168.1.48,192.168.1.49,192.168.1.50 \
SSH_USERS=ubuntu,ubuntu,ubuntu \
SSH_KEY=/Users/you/.ssh/id_rsa \
node setup-k8s-ssh.js
```

Enable netplan per host (writes the IP from `IPS`):
```bash
NETPLAN=true \
NETPLAN_IFACE=ens160 \
NETPLAN_GATEWAY=192.168.1.1 \
NETPLAN_NAMESERVERS=8.8.8.8,8.8.4.4 \
node setup-k8s-ssh.js
```

### Troubleshooting
- Handshake timeout: verify network reachability and port 22 from your machine
- Password prompts: the script auto-supplies sudo password; ensure the provided passwords are correct or use `SSH_KEY`
- Interactive apt dialogs: mitigated via `DEBIAN_FRONTEND=noninteractive` and `NEEDRESTART_MODE=a`
- Different SSH ports: set `SSH_PORT` or `--port`

### Notes
- The script runs hosts sequentially and prints full logs per command
- Netplan step is optional; omit `NETPLAN=true` if network is already configured


