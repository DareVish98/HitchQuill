namespace HitchQuill.Rider.Backend;

/// <summary>
/// Minimal boundary the ReSharper host adapter must implement with an RD call.
/// The portable project intentionally does not reference Rider SDK assemblies:
/// those assemblies are supplied only inside a matching Rider distribution.
/// </summary>
public interface IRdJsonCallEndpoint
{
    IDisposable Register(
        string endpoint,
        Func<string, CancellationToken, ValueTask<string>> handler);
}

/// <summary>
/// Registers the protocol 0.1 raw JSON-RPC dispatcher on an RD-backed endpoint.
/// A product-version-specific backend component owns the endpoint and lifetime.
/// </summary>
public sealed class SemanticBridgeRegistration : IDisposable
{
    public const string Endpoint = "hitchquill.semanticBridge.v0_1";

    private readonly IDisposable registration;

    public SemanticBridgeRegistration(IRdJsonCallEndpoint endpoint, ISemanticBridge bridge)
    {
        ArgumentNullException.ThrowIfNull(endpoint);
        ArgumentNullException.ThrowIfNull(bridge);
        var dispatcher = new SemanticBridgeDispatcher(bridge);
        registration = endpoint.Register(Endpoint, dispatcher.DispatchJsonAsync);
    }

    public static SemanticBridgeRegistration RegisterReSharper(
        IRdJsonCallEndpoint endpoint,
        IReSharperSemanticApi api) =>
        new(endpoint, new ReSharperSemanticBridge(api));

    public void Dispose() => registration.Dispose();
}
