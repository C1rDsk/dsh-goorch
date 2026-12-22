# OpenCode Go limit

Shows how much of the OpenCode Go allowance remains in the 5-hour, weekly, and monthly windows, and warns when the
session's model is switched away from DeepSeek Flash.

The row appears under the composer in every Session:

```
OpenCode Go   осталось 2 ч 32 мин ▬▬ 100%   осталось 3 дн ▬▬▬ 76%   осталось 9 дн ▬▬▬▬ 87%
```

Each meter fills with the remaining percentage and drains as usage counts against the window. Every meter's label is
the time left until that window resets, not the fixed window length: hours and minutes for the 5-hour window (whole
days once more than a day remains, minutes under an hour), whole days for the weekly and monthly windows. A remaining
amount of 15% or less turns amber, and a spent window turns red. Focus a meter or hover it to read the used and
remaining percentages, the exact reset time, and, on the monthly meter, the days left in the subscription. The row
refreshes once a minute and when the window regains focus; when a refresh fails it keeps the last values and marks
them with a dot.

## Tariff windows (peak / off-peak)

Next to the row title a small badge names the current tariff period for the plan's DeepSeek models, computed from the
Moscow clock inside the page (UTC+3, no DST) — no request is involved:

- **peak ×2** — weekdays (Mon–Fri) 04:00–07:00 and 09:00–13:00 MSK: usage counts double against the Go allowance;
- **off-peak** — weekdays 07:00–09:00 and 13:00–04:00 next day, and the whole weekend: the base tariff.

The badge tooltip carries the full schedule and the time the current period ends, so a long run can be planned around
the next changeover. The windows live in the `PEAK_WINDOWS` constant in `client.js`; edit them there if OpenCode
revises the plan. The badge is drawn on the meters row and on the error row alike, because the schedule does not
depend on the usage endpoint.

## Install

This package is a profile bundle: `package.json` declares `dsh.bundle.patch` (the Host row) and `dsh.client` (the Web
half), and every runtime file is listed in `files`. Install it on another profile by pointing Plugin Manager at this
directory:

1. Copy or unpack this folder somewhere stable — the profile links to that directory, so moving or deleting it
   afterwards breaks the installed plugin.
2. In the Web GUI open **Plugins → Add plugin** and choose the package directory; the agent-side equivalent is
   `plugin_manager` `install_bundle` with the absolute package path.
3. The bundle activates without a restart. The meters need the `OPENCODE_GO_API_KEY` credential in the receiving
   profile (credential store first, then the launch environment) and a model route that serves Go; the guard and the
   switch need the shipped model picker.

A zip of this folder is the simplest transfer: unpack, then install the directory as above. To publish instead, remove
`"private": true`, rename the package out of the `@local` scope, and a registry spec (`name@version`) or a Git
repository URL becomes an install target that Plugin Manager can also update later.

## Compatibility

Built and verified against DeepSeek Harness `0.2.2-rc.5` (Desktop; the same client release serves the Web GUI). The Web
half uses the shipped `conversation.composer.dock`, `conversation.input.model.options`, and `shell.overlay` slots and
reads the model picker's `ctx.modelDirectories` store, including its internal catalog store for restoring the
unfiltered list. Re-check the meters, the guard, and the catastrophe switch after upgrading the Harness.

The tariff badge (1.3.0) needs no new API: it is pure clock arithmetic in the page.

## Model switch guard

**GoOrch exception.** When the [GoOrch](../../plugins/go-orch) plugin is installed and the
Session's preset is `goorch` (the orchestrator lead), the guard stands down: that role runs
on GLM-5.3 by design and is covered by the same Go plan. The guard asks the GoOrch host route
`/go-orch/state?session=…` once per session (60 s cache) and hides itself, and its toast, for
that session only. Without the GoOrch plugin nothing changes.

A second dock row reads the Session's selected model from the same per-session model directory the composer's model
picker writes. While the selection is one of the Go-plan models — `deepseek-v4.1-flash`, `deepseek-v4.1-flash-free` or
`glm-5.3` — the row stays hidden. Any other provider/model pair shows the warning:

```
⚠ НЕ ТРОГАЙ, ДЕНЯК НЕ БУДЕТ
```

The warning disappears as soon as a Go-plan model is selected again and follows the selection live, without a reload.
The tooltip names the selected provider/model and asks to switch back. The allowed list is the `ALLOWED_MODELS`
constant in `client.js` (`deepseek-v4.1-flash`, `deepseek-v4.1-flash-free`, `glm-5.3`); GLM-5.3 is on it because it
draws from the same Go allowance, just at a higher rate.

On the switch itself the guard also raises a frame-wide toast in the `shell.overlay` layer, centred on the screen: the
same warning text plus the selected model. It dismisses itself after eight seconds, up to three stack, and is not shown
when a Session merely opens with a non-Flash model already selected — the dock row covers that state.

## Financial catastrophe switch

The composer's model menu gains one switch in its root pane, under the Model and Effort cells:

- **Off (default).** The shared model directory both model entries render from is filtered to the OpenCode Go models:
  the composer's model list and the `/model` popup show DeepSeek Flash and GLM-5.3, the empty provider groups
  disappear, and a Session already sitting on a paid model is moved back to the first Go-plan model right away.
- **On.** The untouched catalog comes back and every model is listed again; the guard row and the toast then cover the
  paid selection.

The choice persists per browser page in `localStorage` (`opencode-go.financial-catastrophe`). Filtering touches the
`ctx.modelDirectories` store owned by the shipped model picker and is reapplied after every catalog reload; switching
the plugin off restores the unfiltered catalog with the rest of the page state.

## Data source

The Host half calls `https://opencode.ai/zen/go/v1/usage` with the OpenCode Go API key already used by the model route and
serves the result to the page over the same-origin route `/opencode-go/usage`, so the key never reaches the browser.
The response carries `usage.rolling`, `usage.weekly`, and `usage.monthly`, each with `percent`, `status`, and `resetsAt`.
No model request is made and nothing is written to the Session log.

The Host also answers `/opencode-go/diagnostics`, which returns the last page-side reports (client startup, guard
injection, and the model the guard currently sees) and the composed client-module graph; it keeps the last 50 GET
reports in memory and disappears with the bundle.

## Configuration

The row is configurable in `cordis.patch.yml`:

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | `OPENCODE_GO_API_KEY` | Credential reference resolved through the harness credential store, then the launch environment |
| `baseURL` | `https://opencode.ai` | OpenCode origin |
| `refreshMs` | `60000` | Host-side cache lifetime in milliseconds (5000–3600000) |
| `timeoutMs` | `10000` | Upstream request timeout in milliseconds |

## Limitations

- Only the Go allowance is shown. The usage endpoint meters the allowance shared by the key's owner — the subscriber
  on Go and Go Plus, a member on Go Teams, or a service account — so two keys of the same owner report the same meters.
  OpenCode exposes no per-API-key breakdown; per-day usage per member or service account lives in the Console
  **Activity › Usage** page and its usage-export API, which needs a Console API key with `Usage › Read`.
- Percentages come from OpenCode's own metering; the plugin does not compute spend or estimate remaining requests.
  A response that carries no `status` counts as spent only when its percentage reaches 100.
- The row lives in the composer dock, so it appears once a Session has a composer; it is not drawn on the new-session
  hero screen.
- The guard is per Session: it reacts to the selection saved in that Session, not to another open Session in the
  background. While the model picker's catalog has not loaded, the row shows nothing rather than guessing.
- The catastrophe switch filters the model directory shared by the composer menu and the `/model` popup; models the
  shipped picker renders through another surface, or a future picker without `ctx.modelDirectories`, are outside it.
- The guard reads the model-selection service (`ctx.modelDirectories`) owned by the shipped model picker. If that
  service is absent (a composition without the model picker), the guard row simply never appears.
- Disabling the bundle removes the row and its route; nothing else changes.
