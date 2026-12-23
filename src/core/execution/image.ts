/** devvm in the pinned version, with a home of its own, and the image that every unattended VM starts from. */
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import which from 'which';
import { getPackageRoot } from '../daemon';

const exec = promisify(execFile);

/** Name of the image layer. */
export const IMAGE = 'agent-hub';

export interface DevvmHome {
	/** One folder for each VM. Short, because the path of a socket below it may have 104 characters. */
	slots: string;
	/** Sessions, output and settings of runs. They outlive the VMs. */
	saves: string;
	sshConfig: string;
	devvm(folder: string, args: string[], timeout?: number): Promise<{ stdout: string }>;
}

/** The version that the hub pins. Another one that happens to be on the PATH was not tested. */
function pinned(name: string): string {
	const mise = which.sync('mise', { nothrow: true });
	const { status, stdout } = spawnSync(mise ?? 'mise', ['which', name], {
		cwd: getPackageRoot(),
		encoding: 'utf8',
	});
	if (status !== 0 || !stdout.trim())
		throw new Error(`${name} is missing. Run "mise install" in ${getPackageRoot()}.`);
	return stdout.trim();
}

/** The VMs of the hub are not mixed with those the user makes: they have their own devvm folders. */
export function openDevvmHome(root: string): DevvmHome {
	const bin = pinned('devvm');
	const env = {
		...process.env,
		PATH: `${dirname(pinned('limactl'))}:${process.env.PATH}`,
		XDG_DATA_HOME: root,
		XDG_CONFIG_HOME: join(root, 'config'),
		DEVVM_LIMA_HOME: join(root, 'lima'),
		DEVVM_FROM: '',
		// devvm moves only when the hub changes its pin.
		DEVVM_NO_TOOL_CHECK: '1',
		DEVVM_NO_RELEASE_CHECK: '1',
	};
	const slots = join(root, 's');
	mkdirSync(slots, { recursive: true, mode: 0o700 });
	return {
		slots,
		saves: join(root, 'saves'),
		sshConfig: join(root, 'devvm', 'ssh_config'),
		devvm(folder, args, timeout = 30_000) {
			const child = exec(bin, args, { cwd: folder, env, timeout, maxBuffer: 1 << 24 });
			child.child.stdin?.end();
			return child;
		},
	};
}

/** A file of the image, as text that a shell can carry. */
const file = (name: string) =>
	readFileSync(join(getPackageRoot(), 'config', 'devvm', name)).toString('base64');

/** devvm runs a layer as one script, so the files travel in it. It builds again when the script changes. */
export function layerScript(): string {
	const put = (name: string, to: string, mode: string) =>
		`echo ${file(name)} | base64 -d | sudo install -D -m ${mode} /dev/stdin ${to}`;
	return `set -euo pipefail
${put('launch.sh', '/opt/agent-hub/launch.sh', '755')}
${put('note.sh', '/opt/agent-hub/note.sh', '644')}
${put('boot.sh', '/opt/agent-hub/boot.sh', '755')}
printf '%s\\n' '[Unit]' 'RequiresMountsFor=/home' '[Service]' 'Type=oneshot' 'RemainAfterExit=yes' 'ExecStart=/opt/agent-hub/boot.sh' '[Install]' 'WantedBy=multi-user.target' | sudo tee /etc/systemd/system/agent-hub-boot.service >/dev/null
sudo systemctl enable -q agent-hub-boot
mkdir -p ~/.config/mise
echo ${file('mise.toml')} | base64 -d > ~/.config/mise/config.toml
echo ${file('mise.lock')} | base64 -d > ~/.config/mise/mise.lock
MISE_LOCKED=1 mise install
# A project may pin its own tools. That must neither replace nor stop the agent.
sudo mkdir -p /opt/agent-hub/agents
for cli in claude opencode pi copilot agy; do sudo ln -s "$(mise which $cli)" /opt/agent-hub/agents/$cli; done
echo 'export MISE_TRUSTED_CONFIG_PATHS=$HOME/work:$HOME/verify' >> ~/.profile
`;
}

/** Takes a few minutes the first time and a moment afterwards. */
export async function buildImage(home: DevvmHome, root: string): Promise<void> {
	const layers = join(root, 'config', 'devvm', 'layers');
	mkdirSync(layers, { recursive: true });
	writeFileSync(join(layers, `${IMAGE}.sh`), layerScript());
	writeFileSync(join(layers, `${IMAGE}.policy`), '');
	await home.devvm(root, ['build', IMAGE, '--no-input'], 1_200_000);
}
