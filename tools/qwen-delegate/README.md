# Local pi delegation metrics

This update targets an existing Windows and WSL pi delegation installation. Keep the machine-specific GPU adapter, wake helper, settings, scope extension and shell launcher private. Install metrics.py and runner.py together in ~/.local/share/qwen-delegate on the Windows drive, install qwen-delegate.ps1 in ~/bin, and update the installed skills from SKILL.md. Python 3.10+ on WSL is required. The existing GPU adapter must provide AGENT, CFG, HERE, Stop, pi_path, ready and server.

Both launchers use the same WSL account and SQLite file ~/.local/state/qwen-delegate/history.sqlite. Reports and feedback never start the GPU. The database stores task IDs, explicit batch aliases, client, mode, start time, outcome, decision and numeric counters. No prompt, response, file paths or environment settings are stored in this database. Reviewable patches remain in the existing separate local proposal folder.

Use the commands in SKILL.md. Success counts ok and proposal divided by finished attempts, including errors and no_change in the denominator. Acceptance counts fully accepted responses divided by all reviewed responses, including partial and rejected. A missing denominator is null. Feedback replaces the previous decision. Each retry is a new attempt. A process killed outside the runner can leave a running row. Times are summed across attempts. Time in queue excludes GPU startup. Missing token counts are separate from known usage. These measurements cannot establish cloud credits saved.

Run the isolated tests with `python3 -B -m unittest discover -v` in this directory.
