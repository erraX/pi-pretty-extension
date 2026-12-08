import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { distillBash, splitShell } from "./shell.ts";

const env = { cwd: "/repo", home: "/home/user" };
const label = (command: string) => distillBash(command, env).label;

describe("distillBash", () => {
	it("drops script plumbing and keeps the effect", () => {
		assert.equal(label("GIT_SEQUENCE_EDITOR=/tmp/s.sh git rebase -i main"), "git rebase -i main");
		assert.equal(label("git checkout feat/x 2>&1 && GIT_EDITOR=true git rebase -i main"), "git checkout feat/x && git rebase -i main");
		assert.equal(label("FOO='a b' BAR=1 npm run build"), "npm run build");
		assert.equal(label("grep x app.log | tail -5"), "grep x app.log | tail -5");
		assert.equal(label('echo "a && b"'), 'echo "a && b"');
		// A pure assignment has no effect to show; the raw line stays.
		assert.equal(label("FOO=bar"), "FOO=bar");
	});

	it("cuts a heredoc body and caps a long chain", () => {
		assert.equal(label("cat > /tmp/todo.txt <<'EOF'\nfirst\nsecond\nEOF"), "cat > /tmp/todo.txt …");
		assert.equal(label("a && b && c && d"), "a && b && c …");
		assert.equal(label("mkdir -p /tmp/x\ngit -C /tmp/x status"), "mkdir -p /tmp/x ; git -C /tmp/x status");
	});

	it("drops a cd into the session directory and shortens paths", () => {
		assert.equal(label("cd /repo && git status"), "git status");
		assert.equal(label("cat /repo/src/a.ts"), "cat src/a.ts");
		assert.equal(label("cat /home/user/.config/x.yaml"), "cat ~/.config/x.yaml");
		// A cd somewhere else is information and stays.
		assert.equal(label("cd /var/tmp && git status"), "cd /var/tmp && git status");
		// A lone cd into the session directory still says something, shortened.
		assert.equal(label("cd /repo"), "cd .");
	});

	it("keeps a long command whole for the renderer to truncate", () => {
		const command = `grep -rn "console" ${"x".repeat(100)}`;
		assert.equal(label(command), command);
	});

	it("splits parts into command heads and args", () => {
		assert.deepEqual(distillBash("git checkout feat/x 2>&1 && git rebase -i main", env).segments, [
			{ text: " git", role: "command" },
			{ text: " checkout feat/x", role: "args" },
			{ text: " && ", role: "args" },
			{ text: "git", role: "command" },
			{ text: " rebase -i main", role: "args" },
		]);
	});
});

describe("splitShell", () => {
	it("respects quotes and subshells", () => {
		const { segments } = splitShell("echo 'a;b' && $(echo x|y) ; end");
		assert.deepEqual(
			segments.map((s) => s.text),
			["echo 'a;b'", "$(echo x|y)", "end"],
		);
	});
});
