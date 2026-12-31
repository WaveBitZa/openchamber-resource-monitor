import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

import { run, type ExecResult } from './exec.ts';

const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';

export const POWERSHELL = [`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, 'powershell.exe'];
export const NVIDIA_SMI_WIN32 = ['nvidia-smi.exe', `${systemRoot}\\System32\\nvidia-smi.exe`];

const POWERSHELL_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

/**
 * OpenChamber starts services with a minimal environment that has no
 * `PSModulePath`. Windows PowerShell then hangs before running anything, even
 * `Write-Output 1`. Measured on a GitHub Windows runner: unset or set to the
 * system module folder it hangs; empty it starts in under a second and still
 * loads the CIM cmdlets.
 */
export const powerShellEnv = (source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const hasModulePath = Object.keys(source).some((name) => name.toUpperCase() === 'PSMODULEPATH');
  return hasModulePath ? source : { ...source, PSModulePath: '' };
};

/**
 * OpenChamber's minimal environment has no `ProgramFiles` either. Without it
 * nvidia-smi exits with "Failed to initialize NVML: Unknown Error", and every
 * NVIDIA machine would fall back to the Windows counters, which know neither
 * the card's name nor its total memory, temperature or power.
 */
export const nvidiaEnv = (source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const entry = (wanted: string) => Object.entries(source).find(([name]) => name.toUpperCase() === wanted)?.[1];
  if (entry('PROGRAMFILES')) return source;
  return { ...source, ProgramFiles: `${entry('SYSTEMDRIVE') ?? 'C:'}\\Program Files` };
};

export const runPowerShell = (script: string, timeout?: number): Promise<ExecResult> =>
  run(POWERSHELL, [...POWERSHELL_ARGS, script], timeout, powerShellEnv());

/** Afterburner itself measures about once a second. */
export const AFTERBURNER_INTERVAL_MS = 1_000;

/** What the helper can be asked. The answers are parsed in `parse-windows.ts`. */
export type HelperQuestion = 'disks' | 'io' | 'gpu' | 'programs' | 'afterburner';

/**
 * Starting PowerShell costs about a second, too much for a 2 s tick, and a loop
 * that measures by itself costs the same whether anybody looks or not. This one
 * blocks on its standard input, answers one question per line and does nothing
 * in between. It ends when the service does, because its input then closes.
 *
 * `ReadCategory` reads the raw counters in one call: about 1 ms for the disks and
 * 5 ms for the GPU engines, where the WMI classes over the same counters keep
 * WmiPrvSE busy for seconds. .NET finds the English names on every Windows language.
 *
 * Afterburner's block is only opened for reading, and only exists while it runs.
 */
const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$out = New-Object IO.StreamWriter ([Console]::OpenStandardOutput()), (New-Object Text.UTF8Encoding $false)
$out.AutoFlush = $true
$known = @{}
function Read-Category($name) {
  if (-not $known[$name]) { $known[$name] = New-Object Diagnostics.PerformanceCounterCategory $name }
  return ,$known[$name].ReadCategory()
}
function Get-Disks {
  foreach ($d in [IO.DriveInfo]::GetDrives()) {
    if ($d.DriveType -eq 'Fixed' -and $d.IsReady) { "$($d.Name.Substring(0, 2)),$($d.TotalSize),$($d.TotalFreeSpace),$($d.VolumeLabel)" }
  }
}
function Get-Io {
  $c = Read-Category 'LogicalDisk'
  $r = $c['Disk Read Bytes/sec']; $w = $c['Disk Write Bytes/sec']; $time = 0
  foreach ($k in $r.Keys) { $time = $r[$k].Sample.TimeStamp100nSec; if ($k -match '^[a-z]:$') { "$k,$($r[$k].RawValue),$($w[$k].RawValue)" } }
  "time,$time"
}
function Get-Gpu {
  $u = (Read-Category 'GPU Engine')['Utilization Percentage']; $time = 0
  foreach ($k in $u.Keys) { if ($k.EndsWith('engtype_3d')) { $s = $u[$k].Sample; $time = $s.TimeStamp100nSec; "$k,$($s.RawValue)" } }
  $m = (Read-Category 'GPU Adapter Memory')['Dedicated Usage']
  foreach ($k in $m.Keys) { "memory,$k,$($m[$k].RawValue)" }
  "time,$time"
}
function Get-Programs {
  $c = Read-Category 'Process'
  $id = $c['ID Process']; $p = $c['% Processor Time']; $w = $c['Working Set - Private']; $time = 0
  foreach ($k in $p.Keys) { $s = $p[$k].Sample; $time = $s.TimeStamp100nSec; "$($id[$k].RawValue),$($s.RawValue),$($w[$k].RawValue),$($p[$k].InstanceName)" }
  "time,$time"
}
function Get-Afterburner {
  $map = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('MAHMSharedMemory', 'Read')
  try {
    $view = $map.CreateViewStream(0, 0, 'Read'); $read = New-Object IO.BinaryReader $view
    $sign = $read.ReadUInt32(); $null = $read.ReadUInt32(); $head = $read.ReadUInt32(); $count = $read.ReadUInt32(); $size = $read.ReadUInt32()
    if ($sign -ne 0x4D41484D -or $size -lt 1324) { return }
    "time,$($read.ReadUInt32())"
    for ($i = 0; $i -lt $count; $i++) {
      $view.Position = $head + $i * $size + 1300
      $value = $read.ReadSingle(); $view.Position += 12; $gpu = $read.ReadUInt32(); $source = $read.ReadUInt32()
      if ($source -eq 0 -or $source -eq 0x61 -or $source -eq 0x80) { "$source,$gpu,$value" }
    }
  } finally { $map.Dispose() }
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id, $what = $line.Split(' ')
  try {
    $rows = switch ($what) {
      'disks' { Get-Disks } 'io' { Get-Io } 'gpu' { Get-Gpu } 'programs' { Get-Programs } 'afterburner' { Get-Afterburner }
    }
    $out.WriteLine("$id ok $($rows -join '|')")
  } catch { $out.WriteLine("$id failed") }
}
`;

const ANSWER_TIMEOUT_MS = 15_000;

export type Helper = {
  /** The raw answer, or `null` when the helper could not give one. */
  ask: (question: HelperQuestion) => Promise<string | null>;
  /** True once no PowerShell could be started. */
  missing: () => boolean;
  stop: () => void;
};

export const createHelper = (timeoutMs = ANSWER_TIMEOUT_MS): Helper => {
  let child: ChildProcess | null = null;
  let missing = false;
  let nextId = 0;
  const waiting = new Map<number, { question: HelperQuestion; answer: (text: string | null) => void }>();

  const giveUp = () => {
    const pending = [...waiting.values()];
    waiting.clear();
    for (const { answer } of pending) answer(null);
  };

  const stop = () => {
    const proc = child;
    child = null;
    proc?.kill();
    giveUp();
  };

  const start = (candidates: string[]) => {
    const [command, ...rest] = candidates;
    if (!command) {
      missing = true;
      giveUp();
      return;
    }
    const proc = spawn(command, [...POWERSHELL_ARGS, HELPER_SCRIPT], {
      env: powerShellEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child = proc;
    proc.once('error', (error) => {
      if (child !== proc) return;
      child = null;
      if ('code' in error && error.code === 'ENOENT') start(rest);
      else giveUp();
    });
    proc.once('exit', () => {
      if (child !== proc) return;
      child = null;
      giveUp();
    });
    // Writing to a helper that just died must not take the service down with it.
    proc.stdin?.on('error', () => undefined);
    for (const [id, { question }] of waiting) proc.stdin?.write(`${id} ${question}\n`);
    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on('line', (line) => {
        const match = /^(\d+) (ok|failed) ?(.*)$/.exec(line);
        if (!match) return;
        const id = Number(match[1]);
        const asked = waiting.get(id);
        waiting.delete(id);
        asked?.answer(match[2] === 'ok' ? match[3] ?? '' : null);
      });
    }
  };

  return {
    ask: (question) => {
      if (missing) return Promise.resolve(null);
      return new Promise((resolve) => {
        const id = nextId++;
        // One that hangs is replaced; the next question starts a new one.
        const timer = setTimeout(stop, timeoutMs);
        waiting.set(id, {
          question,
          answer: (text) => {
            clearTimeout(timer);
            resolve(text);
          },
        });
        // A fresh helper is sent everything that waits, this question included.
        if (child) child.stdin?.write(`${id} ${question}\n`);
        else start(POWERSHELL);
      });
    },
    missing: () => missing,
    stop,
  };
};
