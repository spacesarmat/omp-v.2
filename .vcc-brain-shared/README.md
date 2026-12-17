# VCC Brain

> VCC Brain: Durable context for agent-driven development.

This directory holds project knowledge and instructions used by VCC Brain. VCC Brain turns agent work into lasting project knowledge—instructions, specifications, codebase indexes, and related documents agents own and maintain.

##### Learn more: https://github.com/jwitmann/vcc-brain

---

Install now:

Install the VCC Brain Helper — pick one package manager:

```
# With NPM
npm install --global @jwitmann/vcc-brain-helper
```

Or with Bun (keeps the release-age supply-chain gate at 24 hours):

```
# With Bun
bun add --global --minimum-release-age 1440 @jwitmann/vcc-brain-helper@latest
```

Then install the adapter for your harness — pick exactly one:

```
# Install Claude Code plugin
vcc-brain-helper install claude-code
```

```
# Install Codex plugin
vcc-brain-helper install codex
```

```
# Install OpenCode plugin
vcc-brain-helper install opencode
```

```
# Install Pi plugin
vcc-brain-helper install pi
```

```
# Install DeepSeek Harness plugin
vcc-brain-helper install deepseek
```

Add `--with-vcc` to the opencode, pi, or deepseek install to also install the deterministic VCC compaction engine.