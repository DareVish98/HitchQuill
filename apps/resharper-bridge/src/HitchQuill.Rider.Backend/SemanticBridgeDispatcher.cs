using System.Text.Json;
using System.Text.Json.Serialization;

namespace HitchQuill.Rider.Backend;

public sealed record BridgeRequest(
    string Jsonrpc,
    JsonElement Id,
    string Method,
    JsonElement? Params);

public sealed record BridgeError(int Code, string Message);

public sealed record BridgeResponse(
    string Jsonrpc,
    JsonElement Id,
    object? Result = null,
    BridgeError? Error = null);

/// <summary>
/// JSON-RPC dispatcher for a Rider backend component to host over its RD channel.
/// The SDK-specific component only needs to implement <see cref="ISemanticBridge"/>
/// and forward request JSON here; unsupported capabilities remain explicitly false.
/// </summary>
public sealed class SemanticBridgeDispatcher(
    ISemanticBridge bridge,
    IRiderPolicySettings? policySettings = null)
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
    private readonly IRiderPolicySettings policySettings =
        policySettings ?? new InMemoryRiderPolicySettings();

    public async ValueTask<string> DispatchJsonAsync(
        string requestJson,
        CancellationToken cancellationToken)
    {
        BridgeResponse response;
        try
        {
            var request = JsonSerializer.Deserialize<BridgeRequest>(requestJson, JsonOptions)
                ?? throw new JsonException("request could not be decoded");
            if (request.Id.ValueKind is not (JsonValueKind.String or JsonValueKind.Number))
                throw new JsonException("id must be a string or number");
            if (string.IsNullOrWhiteSpace(request.Method))
                throw new JsonException("method is required");
            response = await DispatchAsync(request, cancellationToken);
        }
        catch (JsonException exception)
        {
            response = new BridgeResponse(
                "2.0",
                JsonDocument.Parse("null").RootElement.Clone(),
                Error: new BridgeError(-32700, exception.Message));
        }
        return JsonSerializer.Serialize(response, JsonOptions);
    }

    public async ValueTask<BridgeResponse> DispatchAsync(
        BridgeRequest request,
        CancellationToken cancellationToken)
    {
        if (request.Jsonrpc != "2.0")
            return Error(request.Id, -32600, "invalid JSON-RPC version");

        try
        {
            return request.Method switch
            {
                "bridge/initialize" => Success(
                    request.Id,
                    SemanticBridgeProtocol.DescribeCapabilities(bridge)),
                "bridge/symbol" => Success(
                    request.Id,
                    bridge.Capabilities.Symbols
                        ? await bridge.ResolveSymbolAsync(
                            RequiredParams<SourceLocation>(request),
                            cancellationToken)
                        : throw new UnsupportedBridgeCapabilityException("symbol resolution")),
                "bridge/inspections" => Success(
                    request.Id,
                    bridge.Capabilities.Inspections
                        ? await CollectAsync(
                            bridge.GetInspectionsAsync(
                                RequiredParams<FileParams>(request).File,
                                cancellationToken),
                            cancellationToken)
                        : throw new UnsupportedBridgeCapabilityException("inspections")),
                "bridge/debugContext" => Success(
                    request.Id,
                    bridge.Capabilities.Debugger
                        ? await bridge.GetDebugContextAsync(cancellationToken)
                        : throw new UnsupportedBridgeCapabilityException("debug context")),
                "bridge/applyRefactoring" => await ApplyRefactoringAsync(request, cancellationToken),
                "bridge/policySettings" => Success(
                    request.Id,
                    await policySettings.GetAsync(cancellationToken)),
                "bridge/setCommandPolicy" => await SetCommandPolicyAsync(request, cancellationToken),
                "bridge/revokeCommandGrant" => Success(
                    request.Id,
                    await policySettings.RevokeGrantAsync(
                        RequiredParams<GrantParams>(request).GrantId,
                        cancellationToken)),
                "bridge/setUnattendedSettings" => await SetUnattendedSettingsAsync(
                    request,
                    cancellationToken),
                "bridge/stopUnattended" => await StopUnattendedAsync(request, cancellationToken),
                _ => Error(request.Id, -32601, $"method not found: {request.Method}"),
            };
        }
        catch (JsonException exception)
        {
            return Error(request.Id, -32602, exception.Message);
        }
        catch (OperationCanceledException)
        {
            return Error(request.Id, -32800, "request cancelled");
        }
        catch (UnsupportedBridgeCapabilityException exception)
        {
            return Error(request.Id, -32601, $"{exception.Capability} is not available");
        }
        catch (Exception exception)
        {
            return Error(request.Id, -32603, exception.Message);
        }
    }

    private async ValueTask<BridgeResponse> ApplyRefactoringAsync(
        BridgeRequest request,
        CancellationToken cancellationToken)
    {
        if (!bridge.Capabilities.RefactorSafeEdits)
            return Error(request.Id, -32601, "safe refactoring is not available");

        var parameters = RequiredParams<RefactoringParams>(request);
        var result = await bridge.ApplyRefactoringAsync(
            parameters.RefactoringId,
            parameters.Arguments,
            cancellationToken);
        return Success(request.Id, result);
    }

    private async ValueTask<BridgeResponse> SetCommandPolicyAsync(
        BridgeRequest request,
        CancellationToken cancellationToken)
    {
        var value = RequiredParams<CommandPolicyParams>(request).Policy;
        var canonical = value switch
        {
            "always-ask" => CommandExecutionPolicy.AlwaysAsk,
            "sandbox" => CommandExecutionPolicy.Sandbox,
            "always-run" => CommandExecutionPolicy.AlwaysRun,
            _ => throw new JsonException("policy must be always-ask, sandbox, or always-run"),
        };
        await policySettings.SetCommandPolicyAsync(canonical, cancellationToken);
        return Success(request.Id, await policySettings.GetAsync(cancellationToken));
    }

    private async ValueTask<BridgeResponse> SetUnattendedSettingsAsync(
        BridgeRequest request,
        CancellationToken cancellationToken)
    {
        await policySettings.SetUnattendedAsync(
            RequiredParams<UnattendedRunSettings>(request),
            cancellationToken);
        return Success(request.Id, await policySettings.GetAsync(cancellationToken));
    }

    private async ValueTask<BridgeResponse> StopUnattendedAsync(
        BridgeRequest request,
        CancellationToken cancellationToken)
    {
        await policySettings.StopUnattendedAsync(cancellationToken);
        return Success(request.Id, await policySettings.GetAsync(cancellationToken));
    }

    private static T RequiredParams<T>(BridgeRequest request)
    {
        if (request.Params is not { } parameters)
            throw new JsonException("params are required");
        return parameters.Deserialize<T>(JsonOptions)
            ?? throw new JsonException("params could not be decoded");
    }

    private static async ValueTask<IReadOnlyList<T>> CollectAsync<T>(
        IAsyncEnumerable<T> source,
        CancellationToken cancellationToken)
    {
        var result = new List<T>();
        await foreach (var value in source.WithCancellation(cancellationToken))
            result.Add(value);
        return result;
    }

    private static BridgeResponse Success(JsonElement id, object? result) =>
        new("2.0", id, Result: result);

    private static BridgeResponse Error(JsonElement id, int code, string message) =>
        new("2.0", id, Error: new(code, message));

    private sealed record FileParams(string File);
    private sealed record CommandPolicyParams(string Policy);
    private sealed record GrantParams(string GrantId);
    private sealed record RefactoringParams(
        string RefactoringId,
        IReadOnlyDictionary<string, string> Arguments);

    private sealed class UnsupportedBridgeCapabilityException(string capability) : Exception
    {
        public string Capability { get; } = capability;
    }
}
