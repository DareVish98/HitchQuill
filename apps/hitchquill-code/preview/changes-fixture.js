// Replays the host's {type: "changes"} message: three files, one of them new.
const client = `--- a/src/Nova/ApiClient.cs
+++ b/src/Nova/ApiClient.cs
@@ -14,16 +14,21 @@ public sealed class ApiClient
     private readonly HttpClient _http;
     private readonly ILogger<ApiClient> _log;

-    public async Task<LinkResult> LinkAsync(string userId, string openerPath)
+    public async Task<LinkResult> LinkAsync(string userId, string withPortalUrl)
     {
         var request = new LinkRequest
         {
             UserId = userId,
-            LinkPath = openerPath,
+            WithPortalUrl = withPortalUrl,
         };

         using var response = await _http.PostAsJsonAsync("v1/opener", request);
         response.EnsureSuccessStatusCode();
+        _log.LogInformation("Linker allocated for {User}", userId);
+
         var body = await response.Content.ReadFromJsonAsync<LinkResult>();
         return body ?? throw new InvalidOperationException("Empty opener response");
     }
@@ -61,7 +66,8 @@ public sealed class ApiClient
     public async Task SendChipClickAsync(string userId, string chipId)
     {
         var payload = new { userId, chipId, origin = "chip" };
-        await _http.PostAsJsonAsync("v1/opener/click", payload);
+        using var response = await _http.PostAsJsonAsync("v1/opener/click", payload);
+        response.EnsureSuccessStatusCode();
     }
`;
const models = `--- a/src/Nova/AgentModels.cs
+++ b/src/Nova/AgentModels.cs
@@ -22,9 +22,13 @@ public sealed record LinkRequest
 {
     public string UserId { get; init; } = "";

-    public string LinkPath { get; init; } = "";
+    public string WithPortalUrl { get; init; } = "";

     public string? ConversationId { get; init; }
+
+    /// <summary>Where the click came from: "chip" or "typed".</summary>
+    public string Origin { get; init; } = "chip";
+
     public DateTimeOffset RequestedAt { get; init; } = DateTimeOffset.UtcNow;
 }
`;
const tests = `--- /dev/null
+++ b/tests/Nova/LinkClickTests.cs
@@ -0,0 +1,14 @@
+using Xunit;
+
+public class LinkClickTests
+{
+    [Fact]
+    public async Task Click_is_recorded_once()
+    {
+        var client = TestClient.Create();
+        await client.SendChipClickAsync("u1", "chip-7");
+        await client.SendChipClickAsync("u1", "chip-7");
+
+        Assert.Equal(1, client.RecordedClicks("chip-7"));
+    }
+}
`;
await new Promise((resolve) => setTimeout(resolve, 0));
window.hitchquillPreview.emit({
	type: "changes",
	title: "Enable Pinned Prompts",
	scope: "last turn",
	added: 33,
	deleted: 9,
	branch: "jdoe-PROJ-1700-pinned-prompts",
	files: [
		{
			path: "src/Nova/ApiClient.cs",
			added: 11,
			deleted: 6,
			status: "M",
			unified: client,
		},
		{
			path: "src/Nova/AgentModels.cs",
			added: 7,
			deleted: 3,
			status: "M",
			unified: models,
		},
		{
			path: "tests/Nova/LinkClickTests.cs",
			added: 14,
			deleted: 0,
			status: "A",
			unified: tests,
		},
		{ path: "docs/opener.md", added: 3, deleted: 1, status: "M" },
	],
});
