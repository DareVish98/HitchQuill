namespace HitchQuill.Rider.Backend;

public sealed record SourceLocation(string File, int Line, int Column);
public sealed record SymbolContext(
    string Name,
    string Kind,
    string? Documentation,
    SourceLocation Declaration,
    IReadOnlyList<SourceLocation> Usages);
public sealed record InspectionContext(string Id, string Severity, string Message, SourceLocation Location);
public sealed record DebugContext(
    string Configuration,
    string? ActiveStatement,
    IReadOnlyDictionary<string, string> VisibleValues);
public sealed record SemanticBridgeCapabilities(
    bool Symbols = false,
    bool Usages = false,
    bool Inspections = false,
    bool Debugger = false,
    bool RefactorSafeEdits = false,
    bool RunConfigurations = false);

/// <summary>
/// Stable boundary implemented by the Rider/ReSharper host. Keeping SDK types behind
/// this interface lets the portable daemon consume versioned JSON contracts only.
/// </summary>
public interface ISemanticBridge
{
    SemanticBridgeCapabilities Capabilities => new();
    ValueTask<SymbolContext?> ResolveSymbolAsync(SourceLocation location, CancellationToken cancellationToken);
    IAsyncEnumerable<InspectionContext> GetInspectionsAsync(string file, CancellationToken cancellationToken);
    ValueTask<DebugContext?> GetDebugContextAsync(CancellationToken cancellationToken);
    ValueTask<string> ApplyRefactoringAsync(
        string refactoringId,
        IReadOnlyDictionary<string, string> arguments,
        CancellationToken cancellationToken);
}

/// <summary>
/// Version-specific ReSharper backend components implement this small adapter.
/// Calls execute on the ReSharper host and are transported to the frontend over
/// <see cref="SemanticBridgeRegistration"/>'s versioned RD endpoint.
/// </summary>
public interface IReSharperSemanticApi
{
    SemanticBridgeCapabilities Capabilities { get; }
    ValueTask<SymbolContext?> ResolveSymbolAsync(
        SourceLocation location,
        bool includeUsages,
        CancellationToken cancellationToken);
    IAsyncEnumerable<InspectionContext> GetInspectionsAsync(
        string file,
        CancellationToken cancellationToken);
    ValueTask<DebugContext?> GetDebugContextAsync(CancellationToken cancellationToken);
    ValueTask<string> ApplyRefactoringAsync(
        string refactoringId,
        IReadOnlyDictionary<string, string> arguments,
        CancellationToken cancellationToken);
}

/// <summary>
/// Complete semantic bridge implementation backed by ReSharper services. The
/// adapter owns product-specific threading/read-lock details; this class keeps
/// capability negotiation and cancellation behavior consistent across Rider
/// versions.
/// </summary>
public sealed class ReSharperSemanticBridge(IReSharperSemanticApi api) : ISemanticBridge
{
    public SemanticBridgeCapabilities Capabilities => api.Capabilities;

    public ValueTask<SymbolContext?> ResolveSymbolAsync(
        SourceLocation location,
        CancellationToken cancellationToken) =>
        api.ResolveSymbolAsync(location, Capabilities.Usages, cancellationToken);

    public IAsyncEnumerable<InspectionContext> GetInspectionsAsync(
        string file,
        CancellationToken cancellationToken) =>
        api.GetInspectionsAsync(file, cancellationToken);

    public ValueTask<DebugContext?> GetDebugContextAsync(CancellationToken cancellationToken) =>
        api.GetDebugContextAsync(cancellationToken);

    public ValueTask<string> ApplyRefactoringAsync(
        string refactoringId,
        IReadOnlyDictionary<string, string> arguments,
        CancellationToken cancellationToken)
    {
        if (!Capabilities.RefactorSafeEdits)
            throw new NotSupportedException("safe refactoring is not available");
        return api.ApplyRefactoringAsync(refactoringId, arguments, cancellationToken);
    }
}

public static class SemanticBridgeProtocol
{
    public const string Version = "0.1";

    public static object DescribeCapabilities(ISemanticBridge bridge) => new
    {
        protocolVersion = Version,
        symbols = bridge.Capabilities.Symbols,
        usages = bridge.Capabilities.Usages,
        inspections = bridge.Capabilities.Inspections,
        debugger = bridge.Capabilities.Debugger,
        refactorSafeEdits = bridge.Capabilities.RefactorSafeEdits,
        runConfigurations = bridge.Capabilities.RunConfigurations,
    };
}
