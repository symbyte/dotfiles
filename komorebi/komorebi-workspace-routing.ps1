$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$cli = (Get-Command komorebic.exe -ErrorAction Stop).Source
if (-not (Get-Process komorebi -ErrorAction SilentlyContinue)) { exit 0 }

function Read-KomorebiJson([string]$Command) {
    $result = & $cli $Command
    if ($LASTEXITCODE -ne 0) { throw "komorebic $Command failed" }
    return ($result | ConvertFrom-Json)
}

function Set-Property($Object, [string]$Name, $Value) {
    $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
}

$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'komorebi.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$state = Read-KomorebiJson state
if ($state.is_paused) { exit 0 }

# Native named rules also cache numeric indices. Export the live layouts, not
# the startup topology, and reload in-place rather than replacing the manager.
$runtime = Read-KomorebiJson generate-static-config
foreach ($property in $runtime.PSObject.Properties) {
    if ($property.Name -ne 'monitors') {
        Set-Property $source $property.Name $property.Value
    }
}
$definitions = @{}
foreach ($monitor in $source.monitors) {
    foreach ($workspace in $monitor.workspaces) {
        $definitions[$workspace.name] = $workspace
    }
}
# Workspaces moving onto the portrait secondary monitor stack top to bottom;
# moving back restores their configured layout. Layouts chosen on a monitor
# persist, so only a monitor change since the previous sync resets them.
$secondaryMonitorLayout = 'Rows'
$runtimePath = Join-Path $env:LOCALAPPDATA 'komorebi\workspace-routing.json'
$previousMonitor = @{}
if (Test-Path -LiteralPath $runtimePath) {
    $previous = Get-Content -LiteralPath $runtimePath -Raw -Encoding UTF8 | ConvertFrom-Json
    for ($mi = 0; $mi -lt $previous.monitors.Count; $mi++) {
        foreach ($workspace in $previous.monitors[$mi].workspaces) {
            $previousMonitor[$workspace.name] = $mi
        }
    }
}
$present = @{}
for ($mi = 0; $mi -lt $runtime.monitors.Count; $mi++) {
    $monitor = $runtime.monitors[$mi]
    for ($wi = 0; $wi -lt $monitor.workspaces.Count; $wi++) {
        $workspace = $monitor.workspaces[$wi]
        $live = $state.monitors.elements[$mi].workspaces.elements[$wi]
        if ($null -eq $live.name) {
            # Static configurations require names, including empty fallback slots.
            $workspace.name = "Unassigned-$mi-$wi"
        } else {
            $workspace.name = $live.name
        }
        $present[$workspace.name] = $true
        if ($previousMonitor.ContainsKey($workspace.name) -and $previousMonitor[$workspace.name] -ne $mi) {
            if ($mi -eq 1) {
                Set-Property $workspace 'layout' $secondaryMonitorLayout
            } elseif ($definitions.ContainsKey($workspace.name) -and $null -ne $definitions[$workspace.name].layout) {
                Set-Property $workspace 'layout' $definitions[$workspace.name].layout
            }
        }
        foreach ($key in @('initial_workspace_rules', 'workspace_rules')) {
            $workspace.PSObject.Properties.Remove($key)
            if ($definitions.ContainsKey($workspace.name)) {
                $rules = $definitions[$workspace.name].$key
                if ($null -ne $rules) { Set-Property $workspace $key $rules }
            }
        }
        # The native exporter omits workspace wallpapers; keep the live value.
        Set-Property $workspace 'wallpaper' $live.wallpaper
        Set-Property $workspace 'tile' $live.tile
    }
}
# Display replacement can remove named workspaces. Restore missing destinations
# on their configured monitor, or the remaining monitor in a single-screen session.
for ($mi = 0; $mi -lt $source.monitors.Count; $mi++) {
    $target = [Math]::Min($mi, $runtime.monitors.Count - 1)
    foreach ($workspace in $source.monitors[$mi].workspaces) {
        if (-not $present.ContainsKey($workspace.name)) {
            $runtime.monitors[$target].workspaces += $workspace
            $present[$workspace.name] = $true
        }
    }
}
$source.monitors = $runtime.monitors
# Generated topology is positional; saved display templates must not override it.
$source.PSObject.Properties.Remove('monitor_configurations')
$json = $source | ConvertTo-Json -Depth 100
[IO.File]::WriteAllText($runtimePath, $json, (New-Object Text.UTF8Encoding $false))

# Windows PowerShell 5.1 has Unix sockets but no UnixDomainSocketEndPoint class.
Add-Type -TypeDefinition @'
public sealed class KomorebiSocketEndpoint : System.Net.EndPoint {
    private readonly string path;
    public KomorebiSocketEndpoint(string path) { this.path = path; }
    public override System.Net.Sockets.AddressFamily AddressFamily {
        get { return System.Net.Sockets.AddressFamily.Unix; }
    }
    public override System.Net.SocketAddress Serialize() {
        var bytes = System.Text.Encoding.UTF8.GetBytes(path);
        var address = new System.Net.SocketAddress(AddressFamily, 2 + bytes.Length + 1);
        for (int i = 0; i < bytes.Length; i++) address[2 + i] = bytes[i];
        return address;
    }
}
'@
$socket = New-Object Net.Sockets.Socket ([Net.Sockets.AddressFamily]::Unix), ([Net.Sockets.SocketType]::Stream), ([Net.Sockets.ProtocolType]::Unspecified)
try {
    $socket.Connect((New-Object KomorebiSocketEndpoint (Join-Path $env:LOCALAPPDATA 'komorebi\komorebi.sock')))
    $message = @{ type = 'ReloadStaticConfiguration'; content = $runtimePath } | ConvertTo-Json -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($message)
    $offset = 0
    while ($offset -lt $bytes.Length) {
        $sent = $socket.Send($bytes, $offset, $bytes.Length - $offset, [Net.Sockets.SocketFlags]::None)
        if ($sent -eq 0) { throw 'Komorebi socket closed before the configuration was sent' }
        $offset += $sent
    }
} finally {
    $socket.Dispose()
}
& $cli retile
if ($LASTEXITCODE -ne 0) { throw 'Retiling the moved workspace failed' }

# Socket writes do not acknowledge rejected configuration messages. Confirm the
# effective destinations, not merely successful delivery to the socket.
$expected = New-Object 'System.Collections.Generic.HashSet[string]'
for ($mi = 0; $mi -lt $source.monitors.Count; $mi++) {
    $workspaces = $source.monitors[$mi].workspaces
    for ($wi = 0; $wi -lt $workspaces.Count; $wi++) {
        foreach ($key in @('initial_workspace_rules', 'workspace_rules')) {
            foreach ($rule in $workspaces[$wi].$key) {
                $initial = $key -eq 'initial_workspace_rules'
                $match = ConvertTo-Json -InputObject $rule -Depth 100 -Compress
                [void]$expected.Add("$mi/$wi/${initial}:$match")
            }
        }
    }
}
$globalState = Read-KomorebiJson global-state
foreach ($rule in $globalState.workspace_rules) {
    $match = ConvertTo-Json -InputObject $rule.matching_rule -Depth 100 -Compress
    $key = "$($rule.monitor_index)/$($rule.workspace_index)/$($rule.initial_only):$match"
    if (-not $expected.Remove($key)) { throw 'Runtime workspace rules do not match the current workspace order' }
}
if ($expected.Count -ne 0) { throw 'Komorebi did not load all configured workspace rules' }
