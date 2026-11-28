# Security

## Reporting a vulnerability

Report security issues privately through GitHub: **Security → Report a vulnerability** on this repository. Do not open a public issue.

Include what you found, how to reproduce it, and what it affects. You will get an acknowledgement and a plan for a fix.

## Scope

In scope: anything in this repository that could make the agent post, send, publish, merge, spend or contact someone without a completed decision; send an outbound action whose payload differs from the one the approver saw; leak credentials or workspace data into logs, output or the webhook; change Quiver context without a person's approval; or accept an unsigned or wrongly signed deploy webhook.

The Artemis plugin, which supplies the skills, has its own repository and policy: https://github.com/built-for-devs/artemis.
