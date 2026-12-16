import {resolve} from 'node:path';
import process from 'node:process';
import {type Subprocess, execa} from 'execa';
import {type DefaultTask, tasklist} from 'tasklist';
import type {
	DataFormat,
	Device,
	FileFormat,
	SayOptions,
	WindowsSayProcess,
	WindowsVoice,
} from '../types.js';

const powershellCommand = 'powershell.exe';
const powershellArguments = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const winSayMarker = 'NATIVE_SAY_TTS_PROCESS';
const markerLookupEnvironmentVariable = 'NATIVE_SAY_LOOKUP_MARKER';
const killSignals = new Set(['SIGKILL', 'SIGTERM']);
const runningPowerShellProcesses = new Map<number, Subprocess>();

let runningPowerShellPid: number | undefined;

const isNonEmptyString = (value: string | undefined): value is string => typeof value === 'string' && value !== '';

export const runPowerShell = async (
	command: string,
	options: {
		track?: boolean;
		input?: string;
	} = {},
) => {
	const subprocess = execa(powershellCommand, [...powershellArguments, options.track ? `# ${winSayMarker}\n${command}` : command], {
		env: {
			...process.env,
			...(options.track && {[winSayMarker]: '1'}),
		},
		input: options.input,
		reject: false,
	});

	if (options.track) {
		runningPowerShellPid = subprocess.pid;
		if (subprocess.pid !== undefined) {
			runningPowerShellProcesses.set(subprocess.pid, subprocess);
		}
	}

	try {
		const result = await subprocess;
		if (result.exitCode === 0 || (result.signal !== undefined && killSignals.has(result.signal))) {
			return {
				stdout: result.stdout,
				stderr: result.stderr,
			};
		}

		throw new Error(result.stderr === '' ? `${powershellCommand} exited with code ${result.exitCode ?? 'unknown'}` : result.stderr);
	} finally {
		if (options.track && subprocess.pid !== undefined) {
			runningPowerShellProcesses.delete(subprocess.pid);
		}

		if (options.track && runningPowerShellPid === subprocess.pid) {
			runningPowerShellPid = undefined;
		}
	}
};

export const createSpeechSynthesizerScript = (script: string) => `
Add-Type -AssemblyName System.Speech
$synthesizer = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
${script}
} finally {
	$synthesizer.Dispose()
}
`;

export async function say(text: string, options: SayOptions = {}) {
	const {voice, rate, volume, outputFile} = options;
	if (rate !== undefined && (!Number.isSafeInteger(rate) || rate < -10 || rate > 10)) {
		throw new RangeError('rate must be an integer between -10 and 10');
	}

	if (volume !== undefined && (!Number.isSafeInteger(volume) || volume < 0 || volume > 100)) {
		throw new RangeError('volume must be an integer between 0 and 100');
	}

	if (!options.skipRunningCheck) {
		await killRunningSay();
	}

	const script = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$speech = [Console]::In.ReadToEnd() | ConvertFrom-Json
${createSpeechSynthesizerScript(`
	if ($null -ne $speech.voice) { $synthesizer.SelectVoice($speech.voice) }
	if ($null -ne $speech.rate) { $synthesizer.Rate = $speech.rate }
	if ($null -ne $speech.volume) { $synthesizer.Volume = $speech.volume }
	if ($null -ne $speech.outputFile) {
		$synthesizer.SetOutputToWaveFile($speech.outputFile)
	} else {
		$synthesizer.SetOutputToDefaultAudioDevice()
	}
	$synthesizer.Speak($speech.text)
`)}`;

	await runPowerShell(script, {
		track: true,
		input: JSON.stringify({
			text,
			voice: isNonEmptyString(voice) ? voice : undefined,
			rate,
			volume,
			outputFile: isNonEmptyString(outputFile) ? resolve(outputFile) : undefined,
		}),
	});
}

export const getVoices = async () => {
	const {stdout} = await runPowerShell(createSpeechSynthesizerScript(`
	$synthesizer.GetInstalledVoices() | ForEach-Object {
		$voice = $_.VoiceInfo
		[PSCustomObject]@{
			name = $voice.Name
			culture = $voice.Culture.Name
			gender = $voice.Gender.ToString()
			age = $voice.Age.ToString()
			description = $voice.Description
			enabled = $_.Enabled
		}
	} | ConvertTo-Json -Compress
`));

	if (stdout.trim() === '') {
		return [];
	}

	const voices: unknown = JSON.parse(stdout);
	if (Array.isArray(voices)) {
		return voices.filter(voice => isVoice(voice));
	}

	return isVoice(voices) ? [voices] : [];
};

export const getAudioDevices = async (): Promise<Device[]> => [
	{
		id: 'default',
		name: 'Default audio device',
	},
];

export const getDataFormats = async (_fileFormat: string): Promise<DataFormat[]> => [
	{
		format: 'pcm',
		description: 'Pulse-code modulation',
	},
];

export const getFileFormats = async (): Promise<FileFormat[]> => [
	{
		format: 'wav',
		description: 'Waveform Audio File Format',
		extensions: ['.wav'],
		accFormats: ['pcm'],
	},
];

export const checkIfSayIsRunning = async (): Promise<WindowsSayProcess | undefined> => {
	const [sayProcess] = await getRunningSayProcesses();
	return sayProcess;
};

export const killRunningSay = async () => {
	const sayProcesses = await getRunningSayProcesses();
	for (const sayProcess of sayProcesses) {
		try {
			const subprocess = runningPowerShellProcesses.get(sayProcess.pid);
			if (subprocess) {
				// Preserve the termination signal reported to the pending say() call on Windows.
				subprocess.kill();
			} else {
				process.kill(sayProcess.pid);
			}
		} catch (error) {
			// Speech may finish between discovering the process and stopping it.
			if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') {
				throw error;
			}
		}
	}
};

const getRunningSayProcesses = async (): Promise<WindowsSayProcess[]> => {
	const processMap = new Map<number, WindowsSayProcess>();
	const trackedProcess = await getTrackedPowerShellProcess();
	if (trackedProcess) {
		processMap.set(trackedProcess.pid, trackedProcess);
	}

	for (const sayProcess of await getMarkedPowerShellProcesses()) {
		processMap.set(sayProcess.pid, sayProcess);
	}

	// Iterator#toArray() requires Node.js 22; preserve Node.js 20 compatibility.
	// eslint-disable-next-line unicorn/prefer-iterator-to-array
	return [...processMap.values()];
};

const getTrackedPowerShellProcess = async (): Promise<WindowsSayProcess | undefined> => {
	if (runningPowerShellPid === undefined) {
		return undefined;
	}

	const processList = await tasklist({
		filter: [
			`PID eq ${runningPowerShellPid}`,
			`IMAGENAME eq ${powershellCommand}`,
		],
	});
	const found = processList.find((task): task is DefaultTask => task.pid === runningPowerShellPid && task.imageName.toLowerCase() === powershellCommand);
	if (!found) {
		return undefined;
	}

	return {
		platform: 'win32',
		pid: found.pid,
		name: found.imageName,
		command: powershellCommand,
		raw: found,
	};
};

const getMarkedPowerShellProcesses = async (): Promise<WindowsSayProcess[]> => {
	const result = await execa(powershellCommand, [
		...powershellArguments,
		`
$marker = $env:${markerLookupEnvironmentVariable}
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object {
	$_.ProcessId -ne $PID -and
	$_.CommandLine -like "*$marker*"
} | ForEach-Object {
	[PSCustomObject]@{
		pid = [int]$_.ProcessId
		name = $_.Name
		command = $_.CommandLine
	}
} | ConvertTo-Json -Compress
`,
	], {
		env: {
			...process.env,
			[markerLookupEnvironmentVariable]: winSayMarker,
		},
		reject: false,
	});

	if (result.exitCode !== 0) {
		throw new Error(result.stderr === '' ? `${powershellCommand} exited with code ${result.exitCode ?? 'unknown'}` : result.stderr);
	}

	if (result.stdout.trim() === '') {
		return [];
	}

	const parsedProcesses: unknown = JSON.parse(result.stdout);
	const processes = Array.isArray(parsedProcesses) ? parsedProcesses : [parsedProcesses];
	return processes
		.filter(processInfo => isMarkedPowerShellProcess(processInfo))
		.map(processInfo => ({
			platform: 'win32',
			pid: processInfo.pid,
			name: processInfo.name,
			command: processInfo.command,
			raw: processInfo,
		}));
};

const isMarkedPowerShellProcess = (value: unknown): value is {
	pid: number;
	name: string;
	command: string;
} => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const processInfo = value as Partial<Record<'command' | 'name' | 'pid', unknown>>;
	return typeof processInfo.pid === 'number'
		&& Number.isSafeInteger(processInfo.pid)
		&& typeof processInfo.name === 'string'
		&& typeof processInfo.command === 'string';
};

const isVoice = (value: unknown): value is WindowsVoice => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const voice = value as Partial<Record<keyof WindowsVoice, unknown>>;
	return typeof voice.name === 'string'
		&& typeof voice.culture === 'string'
		&& typeof voice.gender === 'string'
		&& typeof voice.age === 'string'
		&& typeof voice.description === 'string'
		&& typeof voice.enabled === 'boolean';
};
