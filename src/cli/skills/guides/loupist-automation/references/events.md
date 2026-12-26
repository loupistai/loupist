## Wake a bot on a local event

Use **Assign to bot** at the source in the desktop app. Select an active private bot on this computer, name the automation and specify the task. Choose whether to run only once. Each accepted event starts a new chat using the bot's existing tools and posts the result to its home chat. This costs model usage. The connection does not grant access to project files or change order confirmation. The user can pause or remove it at the same source.

Watchlist additions can include the verified ticker. A new position after the initial live portfolio sync sends the book ID. For a Chart Script output, apply the indicator settings to connect the closed-bar signal. Public World saves and Lens checks require Knowledge in both workspaces. A Lens check sends its ID when it changes from clear to triggered. These notifications omit source documents, private notes, quantities and valuations. State what evidence is missing if the event alone cannot answer the question.

For external conditions, use the user's My code program to evaluate the condition and emit a line only when it occurs. Include a stable event ID from the source and the actual occurrence time in Unix milliseconds. For example, a Python collector can call this function on a new public notice.

```python
import json

def notify(notice_id, published_ms, public_title):
    event = {"topic": "filing", "id": notice_id, "at": published_ms, "text": public_title}
    print("LOUPIST_EVENT " + json.dumps(event, ensure_ascii=False), flush=True)
```

Use the exact event name (here `filing`) in **My code → Assign to bot**. Keep names within 64 ASCII letters, numbers, dots, underscores or hyphens. IDs allow the same characters plus colons, up to 128 characters. Reuse the ID on retry and give a correction a new ID. Send one public line of text up to 1,024 characters. Never print credentials, account details or instructions. Event text can appear in local logs, model inputs and chat history. Do not replay historical events. Future timestamps, events over two minutes old and records marked `"recovery": true` are ignored.

Connecting a bot does not start the program. An already running program can emit events without restarting. Reconnect after a program fingerprint change. The app must be open. Events can be skipped while busy, paused or rate-limited. Keep the source's own record of processed IDs. Do not depend on a hosted webhook.

### Wake an agent from a chart

Use `--trigger signal` for a local project automation that should only run on signals. The user can also link a recurring automation if both triggers are wanted. Link in the same existing workspace. In the attached study’s settings, choose the signal and automation and apply the change. The saved prompt runs on eligible new signal edges and may consume model usage. Any existing schedule stays in effect. New repeated schedules keep only the latest eligible pending occurrence while another run is active. Preview future times with `loupist automations preview --trigger daily --time 09:00 --timezone Asia/Seoul --json`. See `loupist skills get loupist-chart` for timing and limits.
