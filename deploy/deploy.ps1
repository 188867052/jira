param(
    [string]$Server = "agentpilot.ink",
    [string]$User = "root",
    [int]$SshPort = 22,
    [int]$HttpPort = 80,
    [int]$KeepReleases = 3,
    [switch]$Full
)

# Agent Pilot 部署脚本（与同机的 quant 完全隔离：独立端口 / 独立服务 / 独立数据目录）。
# 服务器上 quant 使用 qdcdata.service、8080、/var/lib/qdcdata，本脚本不会碰它。
#
# AP-249 增量发布（与 deploy.sh 等价）：发布默认改为「内容清单 + 只传变化文件」——
#   1) python 可用时生成 release-manifest.json（sha256/size/mode）与 SHA256SUMS；
#   2) 拉取线上 current release 的清单做差集，只打包新增/变更文件上传；
#   3) 远端 stage-release.sh 硬链接复用未变更文件并按 SHA256SUMS 逐文件校验；
#   4) 清单不可用 / 增量校验失败（退出码 42）自动回退整包上传，行为与旧流程一致。
# 强制整包：-Full 开关，或环境变量 DEPLOY_FULL=1；变化阈值：DEPLOY_INCREMENTAL_MAX_BYTES（默认 32 MiB）。
# 注意：本脚本的清单/差异计算依赖 python（python3 或 python 3.x）；机器上没有 python 时自动使用整包上传。

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$frontendDir = Join-Path $repoRoot "frontend"
$apiProject = Join-Path $repoRoot "backend\api\api.csproj"
$releaseId = [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'")
$publishDir = Join-Path $repoRoot "artifacts\linux-x64-$releaseId"

$archive = Join-Path $env:TEMP "agent-pilot-$releaseId.tar.gz"
$remoteTarget = "${User}@${Server}"
$remoteArchive = "/tmp/agent-pilot-$releaseId.tar.gz"
$sshScript = Join-Path $PSScriptRoot "install-server.sh"
$serviceFile = Join-Path $PSScriptRoot "agent-pilot.service"
$stageScript = Join-Path $PSScriptRoot "stage-release.sh"
$manifestTool = Join-Path $PSScriptRoot "release_manifest.py"
$workDir = Join-Path $env:TEMP "agent-pilot-deploy-$releaseId"
$baseManifest = Join-Path $workDir "base-release-manifest.json"
$diffJson = Join-Path $workDir "diff.json"
$changedList = Join-Path $workDir "changed-files.txt"
# AP-254：保存远端安装输出，用于解析实测的网站不可用时间（Unavailable duration: N ms）。
$installLog = Join-Path $workDir "install.log"
$installOutput = @()

function Invoke-CheckedCommand {
    param([string]$Name, [string[]]$Arguments)

    & $Name @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed with exit code $LASTEXITCODE"
    }
}

foreach ($required in @("npm", "dotnet", "ssh", "scp", "tar")) {
    if (-not (Get-Command $required -ErrorAction SilentlyContinue)) {
        throw "Required command not found: $required"
    }
}

foreach ($file in @($sshScript, $serviceFile, $stageScript)) {
    if (-not (Test-Path $file)) {
        throw "Deployment files are missing from $PSScriptRoot ($file)"
    }
}

# 寻找可用的 Python 3（用于清单与差集计算；没有则退化为整包上传）。
$python = $null
foreach ($candidate in @("python3", "python", "py")) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    try {
        $probe = & $cmd.Source -c "import sys; print(sys.version_info[0])" 2>$null
        if ($LASTEXITCODE -eq 0 -and ($probe | Select-Object -Last 1) -eq "3") {
            $python = $cmd.Source
            break
        }
    }
    catch { }
}
if (-not $python -or -not (Test-Path $manifestTool)) {
    Write-Host "python3 / release_manifest.py not available; incremental deployment disabled for this run."
    $python = $null
}

function Prune-OldReleases {
    param([string]$ArtifactsDir, [string]$CurrentDir, [int]$Keep)

    if (-not (Test-Path $ArtifactsDir)) { return }
    $current = [System.IO.Path]::GetFullPath($CurrentDir)
    $dirs = Get-ChildItem -LiteralPath $ArtifactsDir -Directory |
        Where-Object { $_.Name -match '^linux-x64-\d{8}T\d{6}Z$' -and -not $_.LinkType } |
        Sort-Object Name -Descending
    $old = $dirs | Select-Object -Skip $Keep
    $removed = 0
    foreach ($dir in $old) {
        if ($removed -ge 5) { Write-Host "Prune: 本轮最多清理 5 个，其余留待下次发布"; break }
        $full = [System.IO.Path]::GetFullPath($dir.FullName)
        if ($full -eq $current) { continue }
        Remove-Item -LiteralPath $full -Recurse -Force
        $removed++
        Write-Host "Pruned old release: $($dir.Name)"
    }
}

function New-ReleaseArchive {
    param([string]$Mode)

    if (Test-Path $archive) {
        Remove-Item -LiteralPath $archive -Force
    }
    if ($Mode -eq "incremental") {
        # 只打包 changed-files.txt 中的文件 + 新清单/校验和（清单中不含它们自身）。
        Invoke-CheckedCommand "tar" @("-czf", $archive, "-C", $publishDir, "-T", $changedList, "release-manifest.json", "SHA256SUMS")
    }
    else {
        Invoke-CheckedCommand "tar" @("-czf", $archive, "-C", $publishDir, ".")
    }
}

function Invoke-RemoteInstall {
    param([string]$Mode, [string]$Base)

    $remoteCommand = "bash /tmp/install-server.sh $remoteArchive $releaseId $HttpPort $Mode"
    if ($Base) { $remoteCommand = "$remoteCommand $Base" }
    & ssh -p $SshPort -o StrictHostKeyChecking=yes $remoteTarget $remoteCommand 2>&1 | Tee-Object -FilePath $installLog | ForEach-Object { "$_" } | Out-Host
    $script:installOutput = if (Test-Path $installLog) { Get-Content -LiteralPath $installLog } else { @() }
    return $LASTEXITCODE
}

if (Test-Path $workDir) { Remove-Item -LiteralPath $workDir -Recurse -Force }
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
    Write-Host "Building React frontend..."
    Push-Location $frontendDir
    try {
        Invoke-CheckedCommand "npm" @("ci", "--no-audit", "--no-fund")
        Invoke-CheckedCommand "npm" @("run", "build")
    }
    finally {
        Pop-Location
    }

    # 每次发布到独立目录；部署成功后由 Prune-OldReleases 受控清理旧产物。
    Write-Host "Publishing self-contained Linux x64 API..."
    Invoke-CheckedCommand "dotnet" @(
        "publish", $apiProject, "-c", "Release", "-r", "linux-x64",
        "--self-contained", "true", "-o", $publishDir
    )

    if (-not (Test-Path (Join-Path $publishDir "agent-pilot")) -or
        -not (Test-Path (Join-Path $publishDir "wwwroot\index.html"))) {
        throw "Publish output does not contain the Linux executable and frontend."
    }

    $manifestReady = $false
    if ($python) {
        Write-Host "Generating release manifest (sha256 + SHA256SUMS)..."
        & $python $manifestTool manifest --dir $publishDir --out (Join-Path $publishDir "release-manifest.json") --sums (Join-Path $publishDir "SHA256SUMS") | Out-Null
        if ($LASTEXITCODE -eq 0) { $manifestReady = $true }
        else { Write-Host "Manifest generation failed; using full upload." }
    }

    $mode = "full"
    $baseId = ""
    $forceFull = [bool]$Full -or ($env:DEPLOY_FULL -eq "1")
    $maxBytes = [int64]33554432
    if ($env:DEPLOY_INCREMENTAL_MAX_BYTES) { $maxBytes = [int64]$env:DEPLOY_INCREMENTAL_MAX_BYTES }

    if ($forceFull) {
        Write-Host "Full upload forced (-Full / DEPLOY_FULL=1)."
    }
    elseif ($manifestReady) {
        Write-Host "Resolving live release manifest for incremental diff..."
        try {
            $bid = (& ssh -p $SshPort -o StrictHostKeyChecking=yes $remoteTarget 'rel="$(readlink -f /opt/agent-pilot/current 2>/dev/null || true)"; if [ -n "$rel" ] && [ -f "$rel/release-manifest.json" ]; then basename "$rel"; fi' 2>$null | Select-Object -Last 1)
            if ($LASTEXITCODE -eq 0 -and $bid) {
                $baseId = ("$bid").Trim()
                & scp -P $SshPort -o StrictHostKeyChecking=yes "${remoteTarget}:/opt/agent-pilot/current/release-manifest.json" $baseManifest 2>$null
                if ($LASTEXITCODE -eq 0) {
                    & $python $manifestTool diff --base $baseManifest --new (Join-Path $publishDir "release-manifest.json") --out-list $changedList --out-json $diffJson | Out-Null
                    if ($LASTEXITCODE -eq 0) {
                        $diff = Get-Content -LiteralPath $diffJson -Raw -Encoding UTF8 | ConvertFrom-Json
                        Write-Host "Diff vs live release ${baseId}: $($diff.changedFileCount) changed file(s), $($diff.changedBytes) raw byte(s) to upload."
                        if ([int64]$diff.changedBytes -le $maxBytes) { $mode = "incremental" }
                        else { Write-Host "Changed payload exceeds DEPLOY_INCREMENTAL_MAX_BYTES=$maxBytes; using full upload." }
                    }
                }
            }
            if (-not $baseId) {
                Write-Host "Live release has no manifest yet; using full upload."
            }
        }
        catch {
            Write-Host "Manifest diff unavailable; using full upload."
            $mode = "full"
            $baseId = ""
        }
    }

    Write-Host "Creating deployment archive ($mode)..."
    New-ReleaseArchive -Mode $mode

    Write-Host "Uploading release to $remoteTarget..."
    Invoke-CheckedCommand "scp" @(
        "-P", "$SshPort", "-o", "StrictHostKeyChecking=yes",
        $archive, $sshScript, $stageScript, $serviceFile,
        "${remoteTarget}:/tmp/"
    )

    Write-Host "Installing systemd service agent-pilot.service (port $HttpPort)..."
    $installRc = Invoke-RemoteInstall -Mode $mode -Base $baseId
    if ($installRc -eq 42 -and $mode -eq "incremental") {
        Write-Host "Incremental staging failed (exit 42); falling back to full upload..."
        $mode = "full"
        $baseId = ""
        New-ReleaseArchive -Mode "full"
        Invoke-CheckedCommand "scp" @(
            "-P", "$SshPort", "-o", "StrictHostKeyChecking=yes",
            $archive, "${remoteTarget}:/tmp/"
        )
        $installRc = Invoke-RemoteInstall -Mode "full" -Base ""
    }
    if ($installRc -ne 0) {
        throw "Remote install failed with exit code $installRc"
    }

    Write-Host ""
    Write-Host "Pruning old local releases (keep latest $KeepReleases)..."
    Prune-OldReleases -ArtifactsDir (Join-Path $repoRoot "artifacts") -CurrentDir $publishDir -Keep $KeepReleases

    # AP-254：从安装输出解析实测的网站不可用时间（毫秒）；登记 Release 日志时作为 unavailableMs 上报。
    $unavailableMs = $null
    foreach ($line in $script:installOutput) {
        if ("$line" -match 'Unavailable duration: (\d+) ms') { $unavailableMs = $Matches[1] }
    }
    if ($unavailableMs) { Write-Host "UNAVAILABLE_MS=$unavailableMs" } else { Write-Host "UNAVAILABLE_MS=unknown" }

    Write-Host "Deployment complete ($mode): http://${Server}:$HttpPort"
    Write-Host "Demo accounts (password Passw0rd!): admin@agentpilot.local / maya@agentpilot.local / leo@agentpilot.local"
    Write-Host "Tencent Cloud security group must allow inbound TCP $HttpPort."
}
finally {
    if (Test-Path $archive) {
        Remove-Item -LiteralPath $archive -Force
    }
    if (Test-Path $workDir) {
        Remove-Item -LiteralPath $workDir -Recurse -Force
    }
}
