# za — minimal AI assistant & code generator

`za` is a fast CLI tool that pipes your terminal context straight into an AI model. Designed for lab and classroom environments: one binary, session auth, zero setup per machine.

---

## Install

```sh
curl -fsSL https://zahard.vercel.app/install | bash
```

On Windows (PowerShell):
```powershell
irm https://zahard.vercel.app/install | iex
```

After install, reload your shell (`source ~/.zshrc` / `source ~/.bashrc`) and log in:

```sh
za login
```

---

## Usage

```
za [OPTIONS] <PROMPT...>
za [OPTIONS] <FILE>... <PROMPT>
za <COMMAND>
cat <FILE> | za [OPTIONS] [PROMPT]
```

### Commands

| Command | Alias | Description |
|---|---|---|
| `login` | `-l` | Log in to your account |
| `logout` | `-lo` | Log out |
| `status` | `-s`, `-w` | Check session status |
| `update` | | Update CLI to latest version |
| `version` | `-v` | Show CLI version |
| `uninstall` | `-u` | Remove CLI config data |
| `help` | `-h` | Show help |

### Options

| Flag | Description |
|---|---|
| `-t`, `--thinking` | Use deep reasoning model (Gemini first) |
| `-o <FILE>`, `--output <FILE>` | Save output directly to a file (clean UTF-8, strips code fences) |

---

## Examples

### Basic queries
```sh
za "What is a segmentation fault?"
za Explain binary search in simple terms
za -t "Solve the traveling salesman problem"
```

### File tagging (attach context)
Pass any file path as an argument — `za` automatically detects and attaches it:

```sh
# Attach text/code files — content is inlined as context
za main.rs Cargo.toml "explain this project structure"
za error.html "what is causing this HTML error?"

# Attach images — sent as visual context (requires Gemini)
za screenshot.png "what's wrong with this UI?"
za hello.txt error.html ss.png "analyze the problem and its solution"
```

> **Note:** Image analysis requires Gemini (vision model). If Gemini is unavailable, `za` will tell you clearly and suggest text-only alternatives.

### Piping (stdin)
```sh
cat solution.c | za "find memory leaks or bugs"
gcc main.c 2>&1 | za "explain this error and how to fix it"
git diff | za "write a concise commit message for these changes"
```

### Save output to file
```sh
za -o hello.c "write hello world in c"
cat buggy.c | za -o fixed.c "fix all syntax and logic errors"
```

> Always use `-o` instead of `> file.c` on Windows — shell redirection writes UTF-16 which causes GCC errors.

---

## File Tagging Details

When you pass a file path as an argument:

- **Text / code files** (`.txt`, `.html`, `.rs`, `.c`, `.py`, etc.) — content is read and embedded inline in the prompt as a fenced code block.
- **Image files** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`) — base64-encoded and sent as multimodal visual context. Requires a vision-capable model (Gemini).
- **Non-existent paths** — treated as plain prompt text (no error, same as before).

A summary is printed to `stderr` when files are attached:
```
Attaching 2 file(s):
  📄 error.html (842 chars)
  🖼  screenshot.png (image/png, ~24576 bytes)
```

---

## Rate Limits

- **100 requests/day** per user account
- Quota resets at **midnight UTC**
- Admins are exempt from rate limits

---

## Troubleshooting

**`command not found: za`**  
Reload your shell: `source ~/.zshrc` (macOS) / `source ~/.bashrc` (Linux). On Windows, restart PowerShell.

**GCC: null character / stray `\377`**  
Use `-o` instead of shell redirection (`>`):
```sh
za -o hello.c "write hello world in c"
```

**Rate limit reached**  
You've hit 100 requests today. Quota resets at midnight UTC.

**Account expired / Unauthorized**  
Your lab access has ended. Contact your admin to extend your account.

**Image analysis unavailable**  
Gemini (vision model) is temporarily down. Try again in a few minutes, or use text files / piped input instead.

---

## Development

```sh
npm install
npm run dev        # Dev server at localhost:4321
npm run build      # Production build

cd cli
cargo build        # Build za CLI
cargo test         # Run unit tests
cargo build --release  # Release binary
```

### Environment Variables

| Variable | Description |
|---|---|
| `ZA_API_URL` | Override the API endpoint (default: `http://localhost:4321/api`) |
| `GEMINI_API_KEY` | Gemini API key (required for vision + thinking mode) |
| `GROQ_API_KEY` | Groq API key (fallback provider) |
| `OPENROUTER_API_KEY` | OpenRouter API key (fallback provider) |
| `ZA_DEFAULT_API_URL` | Compile-time default API URL for the CLI binary |
