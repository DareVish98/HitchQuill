using System.Runtime.CompilerServices;
using System.Text.Json;
using HitchQuill.Rider.Backend;

namespace HitchQuill.Rider.Backend.Tests;

public class SemanticBridgeDispatcherTests
{
    [Fact]
    public async Task InitializeReportsOnlyImplementedCapabilities()
    {
        var dispatcher = new SemanticBridgeDispatcher(new FakeBridge());

        var json = await dispatcher.DispatchJsonAsync(
            """{"jsonrpc":"2.0","id":1,"method":"bridge/initialize","params":{}}""",
            CancellationToken.None);
        using var document = JsonDocument.Parse(json);

        Assert.True(document.RootElement.GetProperty("result").GetProperty("symbols").GetBoolean());
        Assert.False(document.RootElement.GetProperty("result").GetProperty("debugger").GetBoolean());
        Assert.Equal("0.1", document.RootElement.GetProperty("result").GetProperty("protocolVersion").GetString());
    }

    [Fact]
    public async Task UnsupportedCapabilityReturnsMethodNotFound()
    {
        var dispatcher = new SemanticBridgeDispatcher(new FakeBridge());

        var json = await dispatcher.DispatchJsonAsync(
            """{"jsonrpc":"2.0","id":"debug","method":"bridge/debugContext"}""",
            CancellationToken.None);
        using var document = JsonDocument.Parse(json);

        Assert.Equal(-32601, document.RootElement.GetProperty("error").GetProperty("code").GetInt32());
    }

    [Fact]
    public async Task MissingRequestIdReturnsParseErrorWithNullId()
    {
        var dispatcher = new SemanticBridgeDispatcher(new FakeBridge());

        var json = await dispatcher.DispatchJsonAsync(
            """{"jsonrpc":"2.0","method":"bridge/initialize"}""",
            CancellationToken.None);
        using var document = JsonDocument.Parse(json);

        Assert.Equal(JsonValueKind.Null, document.RootElement.GetProperty("id").ValueKind);
        Assert.Equal(-32700, document.RootElement.GetProperty("error").GetProperty("code").GetInt32());
    }

    [Fact]
    public async Task RegistrationBindsAndDisposesVersionedEndpoint()
    {
        var endpoint = new FakeEndpoint();

        using (new SemanticBridgeRegistration(endpoint, new FakeBridge()))
        {
            Assert.Equal(SemanticBridgeRegistration.Endpoint, endpoint.Name);
            var response = await endpoint.Handler!(
                """{"jsonrpc":"2.0","id":3,"method":"bridge/symbol","params":{"file":"a.cs","line":1,"column":2}}""",
                CancellationToken.None);
            Assert.Contains("\"name\":\"Example\"", response);
        }

        Assert.True(endpoint.Disposed);
    }

    [Fact]
    public async Task RiderPolicyContractsDefaultSafelyAndExposeStopAction()
    {
        var dispatcher = new SemanticBridgeDispatcher(new FakeBridge());

        var initial = await dispatcher.DispatchJsonAsync(
            """{"jsonrpc":"2.0","id":1,"method":"bridge/policySettings"}""",
            CancellationToken.None);
        Assert.Contains("\"commandPolicy\":\"always-ask\"", initial);
        Assert.Contains("\"keepAwakeWhileApprovedWorkRuns\":false", initial);

        var updated = await dispatcher.DispatchJsonAsync(
            """{"jsonrpc":"2.0","id":2,"method":"bridge/setCommandPolicy","params":{"policy":"sandbox"}}""",
            CancellationToken.None);
        Assert.Contains("\"commandPolicy\":\"sandbox\"", updated);

        var stopped = await dispatcher.DispatchJsonAsync(
            """{"jsonrpc":"2.0","id":3,"method":"bridge/stopUnattended"}""",
            CancellationToken.None);
        Assert.Contains("\"assertionActive\":false", stopped);
    }

    private sealed class FakeBridge : ISemanticBridge
    {
        public SemanticBridgeCapabilities Capabilities => new(Symbols: true);

        public ValueTask<SymbolContext?> ResolveSymbolAsync(
            SourceLocation location,
            CancellationToken cancellationToken) =>
            ValueTask.FromResult<SymbolContext?>(new(
                "Example",
                "class",
                null,
                location,
                []));

        public async IAsyncEnumerable<InspectionContext> GetInspectionsAsync(
            string file,
            [EnumeratorCancellation] CancellationToken cancellationToken)
        {
            await Task.CompletedTask;
            yield break;
        }

        public ValueTask<DebugContext?> GetDebugContextAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<DebugContext?>(null);

        public ValueTask<string> ApplyRefactoringAsync(
            string refactoringId,
            IReadOnlyDictionary<string, string> arguments,
            CancellationToken cancellationToken) =>
            ValueTask.FromResult("unsupported");
    }

    private sealed class FakeEndpoint : IRdJsonCallEndpoint
    {
        public string? Name { get; private set; }
        public Func<string, CancellationToken, ValueTask<string>>? Handler { get; private set; }
        public bool Disposed { get; private set; }

        public IDisposable Register(
            string endpoint,
            Func<string, CancellationToken, ValueTask<string>> handler)
        {
            Name = endpoint;
            Handler = handler;
            return new ActionDisposable(() => Disposed = true);
        }
    }

    private sealed class ActionDisposable(Action action) : IDisposable
    {
        public void Dispose() => action();
    }
}
