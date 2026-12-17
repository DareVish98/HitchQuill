# Security policy

## Reporting a vulnerability

Please don't open a public issue, discussion or pull request for a security
problem. Report it privately through GitHub's private vulnerability reporting:
open the repository's **Security** tab and choose **Report a vulnerability**
(<https://github.com/DareVish98/HitchQuill/security/advisories/new>).

Include what you found, how to reproduce it, the version or commit, and the
impact you expect. You should get an acknowledgement within five working days,
and updates until the problem is fixed. Once a fix is released, the advisory is
published with credit to you unless you prefer otherwise.

## Supported versions

Security fixes go into the latest release and `main`.

## Scope

HitchQuill runs an AI agent that can read files, run commands, call tools and
use a browser on your computer. The controls described in
[docs/security.md](docs/security.md) are part of the security boundary:
permission modes and approvals, the command policy and its protected checks,
sandboxing, credential isolation, the web and browser site checks, and the
team server's authentication, artifact isolation and cloud task isolation. A
way around any of them is in scope, including through prompt injection from
repository content, web pages or MCP responses.

Out of scope:

- Actions a person explicitly approved, or ran in **Unrestricted** mode.
- Problems that need an already-compromised computer or account.
- Vulnerabilities in model providers, MCP servers or other third-party
  services themselves.
