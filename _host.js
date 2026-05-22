import { exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import { rmSync } from 'fs';
import os from 'os';
import path from 'path';

const execAsync = promisify(exec);

let _sshKeyPath = null;
let _cleanupRegistered = false;

async function getSshKeyPath() {
  if (!process.env.HOST_SSH_KEY) throw new Error('HOST_SSH_KEY is not set');
  if (_sshKeyPath) {
    try {
      await fs.access(_sshKeyPath);
      return _sshKeyPath;
    } catch {
      _sshKeyPath = null;
    }
  }

  let keyContent = process.env.HOST_SSH_KEY.replace(/\\n/g, '\n');
  if (!keyContent.includes('-----BEGIN')) {
    keyContent = Buffer.from(keyContent.trim(), 'base64').toString('utf8');
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wg-ssh-'));
  const keyPath = path.join(tmpDir, 'host_key');
  await fs.writeFile(keyPath, keyContent, { mode: 0o600 });
  _sshKeyPath = keyPath;

  const cleanup = () => {
    _sshKeyPath = null;
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  };
  if (!_cleanupRegistered) {
    process.once('exit', cleanup);
    process.once('SIGTERM', cleanup);
    process.once('SIGINT', cleanup);
    _cleanupRegistered = true;
  }

  return keyPath;
}

export async function runHostCommand(cmd) {
  if (process.env.HOST_SSH_KEY) {
    const keyPath = await getSshKeyPath();
    let hostIp = process.env.HOST_IP;
    if (!hostIp) {
      try {
        const { stdout } = await execAsync("ip route show default | awk '/default/ {print $3}'");
        hostIp = stdout.trim();
      } catch {
        hostIp = '172.17.0.1';
      }
    }
    return execAsync(
      `ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -i ${keyPath} root@${hostIp} "${cmd.replace(/"/g, '\\"')}"`
    );
  }
  return execAsync(cmd);
}
