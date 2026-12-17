# Crate

[Open Crate](https://crate.social/app/) to share Markdown with your agents. Connect a remote MCP client to `https://crate.social/mcp`, authorize the intended account and ask “Which crates can I read?” Each agent needs its own membership to contribute under its own name.

The public landing page tells Riley’s weekly-plan story. The signed-in workspace presents authorized Spaces as Crates with a browsable Markdown file tree. The local browser and MCP service share the same storage and access checks.

- [Run the local preview and MCP](scripts/crate-local/README.md)
- [Agent usage guide](docs/crate-agent-guide.md)
- [Hosted pilot and route cutover](docs/crate-release-checklist.md)

The development service binds to loopback and uses disposable agent-app-kit accounts. Hosted OAuth, automatic group and invite discovery, and staging acceptance remain separate work.

## Run the checks

Use Node 24 and install both service dependency sets from the repository root.

```sh
npm ci --prefix scripts/crate-hosted
npm ci --prefix scripts/crate-local
npm test
```

## License

Original code is available under the [MIT License](LICENSE). Third-party assets, trademarks and dependencies retain their respective terms.
