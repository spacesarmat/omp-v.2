# OMP v.2 - GitHub CI watch script.
# Polls GitHub Actions runs and prints status changes.
#
# Usage:
#   powershell -File tools/ci/watch-github.ps1                 # watch until all runs finish
#   powershell -File tools/ci/watch-github.ps1 -Continuous     # watch forever (Ctrl+C to stop)
#   powershell -File tools/ci/watch-github.ps1 -IntervalSeconds 10 -Repo spacesarmat/omp-v.2
#
# Requires: gh CLI authenticated.

param(
    [string]$Repo = 'spacesarmat/omp-v.2',
    [int]$IntervalSeconds = 10,
    [switch]$Continuous
)

$ErrorActionPreference = 'Stop'

function Get-Runs {
    param([string]$RepoName)
    $json = gh run list --repo $RepoName --limit 10 --json name,status,conclusion,attempt,headSha,databaseId 2>$null
    if (-not $json) { return @() }
    return ($json | ConvertFrom-Json)
}

function Format-RunLine {
    param($Run)
    $sha = $Run.headSha.Substring(0, [Math]::Min(7, $Run.headSha.Length))
    $concl = if ($Run.conclusion) { $Run.conclusion } else { '-' }
    return ("{0,-22} {1,-12} {2,-10} attempt={3} {4}  #{5}" -f $Run.name, $Run.status, $concl, $Run.attempt, $sha, $Run.databaseId)
}

$previous = @{}
$iteration = 0

while ($true) {
    $iteration += 1
    $timestamp = (Get-Date).ToString('HH:mm:ss')
    $runs = Get-Runs -RepoName $Repo

    if (-not $runs -or $runs.Count -eq 0) {
        Write-Output "[$timestamp] no runs found for $Repo"
    }
    else {
        Write-Output "[$timestamp] iteration $iteration - $($runs.Count) run(s):"
        foreach ($run in $runs) {
            Write-Output ("  " + (Format-RunLine -Run $run))
            $key = [string]$run.databaseId
            $state = "$($run.status)/$($run.conclusion)"
            if ($previous.ContainsKey($key)) {
                if ($previous[$key] -ne $state) {
                    Write-Output ("    -> CHANGED: $($previous[$key]) => $state")
                    $previous[$key] = $state
                }
            }
            else {
                $previous[$key] = $state
            }
        }

        if (-not $Continuous) {
            $pending = @($runs | Where-Object { $_.status -ne 'completed' })
            if ($pending.Count -eq 0) {
                Write-Output "All runs completed. Stopping watch."
                break
            }
        }
    }

    Start-Sleep -Seconds $IntervalSeconds
}
