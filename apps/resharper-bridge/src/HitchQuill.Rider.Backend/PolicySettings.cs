namespace HitchQuill.Rider.Backend;

public enum CommandExecutionPolicy
{
    AlwaysAsk,
    Sandbox,
    AlwaysRun,
}

public sealed record RiderCommandGrant(
    string Id,
    string WorkspaceRoot,
    string CommandPattern,
    IReadOnlyList<string> Effects,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ExpiresAt = null,
    string? Source = null);

public sealed record UnattendedRunSettings(
    bool KeepAwakeWhileApprovedWorkRuns = false,
    bool AcPowerOnly = true,
    int MaxDurationMinutes = 60);

public sealed record UnattendedRunStatus(
    bool AssertionActive,
    int EligibleRunCount,
    string Platform,
    IReadOnlyList<string> Warnings,
    string? Limitation = null);

public sealed record RiderPolicySnapshot(
    string CommandPolicy,
    IReadOnlyList<RiderCommandGrant> Grants,
    UnattendedRunSettings Unattended,
    UnattendedRunStatus Status);

/// <summary>
/// Rider settings-page/action boundary. The frontend renders this snapshot and
/// forwards mutations to the daemon, which remains the enforcement authority.
/// </summary>
public interface IRiderPolicySettings
{
    ValueTask<RiderPolicySnapshot> GetAsync(CancellationToken cancellationToken);
    ValueTask SetCommandPolicyAsync(CommandExecutionPolicy policy, CancellationToken cancellationToken);
    ValueTask<bool> RevokeGrantAsync(string grantId, CancellationToken cancellationToken);
    ValueTask SetUnattendedAsync(UnattendedRunSettings settings, CancellationToken cancellationToken);
    ValueTask StopUnattendedAsync(CancellationToken cancellationToken);
}

public sealed class InMemoryRiderPolicySettings : IRiderPolicySettings
{
    private readonly List<RiderCommandGrant> grants = [];
    private CommandExecutionPolicy commandPolicy = CommandExecutionPolicy.AlwaysAsk;
    private UnattendedRunSettings unattended = new();
    private UnattendedRunStatus status = new(false, 0, Environment.OSVersion.Platform.ToString(), []);

    public ValueTask<RiderPolicySnapshot> GetAsync(CancellationToken cancellationToken) =>
        ValueTask.FromResult(new RiderPolicySnapshot(
            commandPolicy switch
            {
                CommandExecutionPolicy.AlwaysAsk => "always-ask",
                CommandExecutionPolicy.Sandbox => "sandbox",
                CommandExecutionPolicy.AlwaysRun => "always-run",
                _ => throw new InvalidOperationException("Unknown command policy."),
            },
            grants.ToArray(),
            unattended,
            status));

    public ValueTask SetCommandPolicyAsync(
        CommandExecutionPolicy policy,
        CancellationToken cancellationToken)
    {
        commandPolicy = policy;
        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> RevokeGrantAsync(string grantId, CancellationToken cancellationToken) =>
        ValueTask.FromResult(grants.RemoveAll(grant => grant.Id == grantId) > 0);

    public ValueTask SetUnattendedAsync(
        UnattendedRunSettings settings,
        CancellationToken cancellationToken)
    {
        if (settings.MaxDurationMinutes is < 1 or > 1440)
            throw new ArgumentOutOfRangeException(nameof(settings), "Duration must be 1-1440 minutes.");
        unattended = settings;
        return ValueTask.CompletedTask;
    }

    public ValueTask StopUnattendedAsync(CancellationToken cancellationToken)
    {
        status = status with { AssertionActive = false, EligibleRunCount = 0 };
        return ValueTask.CompletedTask;
    }
}
