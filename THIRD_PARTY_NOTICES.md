# Third-party notices

SuperClaudeCode's original source is licensed under the MIT License in `LICENSE`.
Dependency and platform licenses remain separate and are not replaced by it.

SuperClaudeCode is independently implemented. Its source package does not contain
proprietary product code, internal documentation, corporate service configuration,
credentials, or a copy of the Claude Code engine.

The project uses public open-source components under their respective licenses:

| Component                   | License | Use                                      |
| --------------------------- | ------- | ---------------------------------------- |
| `@inquirer/prompts`         | MIT     | Optional terminal dashboard              |
| `@modelcontextprotocol/sdk` | MIT     | Local in-session MCP management service  |
| `commander`                 | MIT     | Command-line parsing                     |
| `picocolors`                | ISC     | Terminal formatting                      |
| `proper-lockfile`           | MIT     | Concurrent configuration/session locking |
| `zod`                       | MIT     | Data validation                          |

The development toolchain includes TypeScript (Apache-2.0), ESLint (MIT),
typescript-eslint (MIT), Prettier (MIT), esbuild (MIT), and type declarations under
their published licenses. Transitive dependencies retain their own notices.

The public `@anthropic-ai/claude-agent-sdk` package provides local session
catalog, rename and deletion operations. Its published README and Anthropic terms
apply separately from this project's MIT license. The release installer omits the
SDK's optional Claude binaries; it uses the user's separately installed runtime.
Session management does not invoke the SDK's model-execution APIs.

Dependency license files are distributed with the installed packages. Notices for
code included in the optimized CLI bundle are retained in `dist/cli.js.LEGAL.txt`,
with complete bundled-dependency license texts in `dist/THIRD_PARTY_LICENSES.txt`.
Do not remove required copyright or license notices from redistributed dependencies.

Claude Code is installed and licensed separately. SuperClaudeCode uses its documented
CLI, plugin, MCP and hook interfaces; it does not grant Claude usage or redistribute
the engine. Product names identify interoperability, not endorsement.

The Windows pseudoconsole host in `native/TerminalHost.cs` is original project code
using documented operating-system interfaces. The project does not vendor an
operating-system SDK or a third-party terminal implementation. The hosted GitHub
MCP service is accessed through its public interface; its implementation is not bundled.
