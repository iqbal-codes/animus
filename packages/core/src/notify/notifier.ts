import { platform } from "node:os";

export interface NotificationPayload {
  title: string;
  body: string;
  github?: {
    repo: string;
    issueNumber: number;
    token?: string;
  };
}

export class OperatorNotifier {
  readonly enabled: boolean;

  constructor(enabled = process.env["ANIMUS_DISABLE_NOTIFICATIONS"] !== "1") {
    this.enabled = enabled;
  }

  async notify(payload: NotificationPayload): Promise<void> {
    if (this.enabled) {
      this.sendDesktopNotification(payload.title, payload.body);
    }

    if (payload.github) {
      await this.postGitHubComment(
        payload.github.repo,
        payload.github.issueNumber,
        payload.body,
        payload.github.token,
      );
    }
  }

  private sendDesktopNotification(title: string, body: string): void {
    try {
      const os = platform();
      if (os === "linux") {
        Bun.spawn(["notify-send", title, body], { stdout: "ignore", stderr: "ignore" });
      } else if (os === "darwin") {
        const escapedTitle = title.replace(/"/g, '\\"');
        const escapedBody = body.replace(/"/g, '\\"');
        Bun.spawn(
          ["osascript", "-e", `display notification "${escapedBody}" with title "${escapedTitle}"`],
          { stdout: "ignore", stderr: "ignore" },
        );
      }
    } catch {
      // Desktop notification is best-effort only
    }
  }

  private async postGitHubComment(
    repo: string,
    issueNumber: number,
    body: string,
    token?: string,
  ): Promise<void> {
    if (!token) return;
    try {
      await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "animus-software-factory",
        },
        body: JSON.stringify({ body: `**Animus Factory Update**\n\n${body}` }),
      });
    } catch {
      // Best-effort comment
    }
  }
}
