# @local-ivs/cli

`local-ivs` and `local-ivs-realtime` are drop-in replacements for the `aws ivs`
and `aws ivs-realtime` AWS CLI subcommands, pointed at a locally-running
IVS-style cluster instead of AWS.

Output shapes match the AWS CLI exactly, so existing `jq` pipelines keep
working unchanged.

## Installation

```bash
npm install -g @local-ivs/cli
local-ivs configure                          # writes ~/.local-ivs/config
local-ivs create-channel --name "my-channel"
```

## Configuration

The CLI reads `~/.local-ivs/config` (TOML or JSON). Environment variables
override the file.

```toml
endpoint     = "http://localhost:3001"
admin_bearer = "..."
```

| Setting        | Env var                | Default                  |
| -------------- | ---------------------- | ------------------------ |
| `endpoint`     | `LOCAL_IVS_ENDPOINT`   | `http://localhost:3001`  |
| `admin_bearer` | `LOCAL_IVS_BEARER`     | _(none)_                 |

You can also override per-invocation with `--endpoint <url>` and
`--bearer <token>`.

To bootstrap the config file:

```bash
local-ivs configure --endpoint http://localhost:3001 --bearer dev-token
```

## Commands

### `local-ivs`

| Command                                        | AWS equivalent                          |
| ---------------------------------------------- | --------------------------------------- |
| `local-ivs create-channel --name foo`          | `aws ivs create-channel --name foo`     |
| `local-ivs get-channel --arn <arn>`            | `aws ivs get-channel --arn <arn>`       |
| `local-ivs list-channels [--filter-by-name s]` | `aws ivs list-channels`                 |
| `local-ivs delete-channel --arn <arn>`         | `aws ivs delete-channel --arn <arn>`    |
| `local-ivs get-stream-key --arn <arn>`         | `aws ivs get-stream-key --arn <arn>`    |

`create-channel` accepts `--type STANDARD|BASIC` and
`--latency-mode LOW|NORMAL`, defaulting to `STANDARD` / `LOW` like AWS.

### `local-ivs-realtime`

| Command                                                                                | AWS equivalent                                           |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `local-ivs-realtime create-stage --name foo`                                           | `aws ivs-realtime create-stage --name foo`               |
| `local-ivs-realtime get-stage --arn <arn>`                                             | `aws ivs-realtime get-stage --arn <arn>`                 |
| `local-ivs-realtime list-stages`                                                       | `aws ivs-realtime list-stages`                           |
| `local-ivs-realtime delete-stage --arn <arn>`                                          | `aws ivs-realtime delete-stage --arn <arn>`              |
| `local-ivs-realtime create-participant-token --stage-arn <arn> [--capabilities ...]`   | `aws ivs-realtime create-participant-token ...`          |

## Output formatting

Both binaries accept `--output json` (default) and `--output text`, matching
AWS CLI semantics.

## Migration table (sed-replacement)

To migrate scripts from real AWS to local-ivs you can mechanically rewrite the
binary names — flags and output shapes already match.

| `aws ivs ...`                         | `local-ivs ...`                        |
| ------------------------------------- | -------------------------------------- |
| `aws ivs create-channel`              | `local-ivs create-channel`             |
| `aws ivs get-channel`                 | `local-ivs get-channel`                |
| `aws ivs list-channels`               | `local-ivs list-channels`              |
| `aws ivs delete-channel`              | `local-ivs delete-channel`             |
| `aws ivs get-stream-key`              | `local-ivs get-stream-key`             |

| `aws ivs-realtime ...`                | `local-ivs-realtime ...`               |
| ------------------------------------- | -------------------------------------- |
| `aws ivs-realtime create-stage`       | `local-ivs-realtime create-stage`      |
| `aws ivs-realtime get-stage`          | `local-ivs-realtime get-stage`         |
| `aws ivs-realtime list-stages`        | `local-ivs-realtime list-stages`       |
| `aws ivs-realtime delete-stage`       | `local-ivs-realtime delete-stage`      |
| `aws ivs-realtime create-participant-token` | `local-ivs-realtime create-participant-token` |

Bulk-rewrite a script in place with:

```bash
sed -i '' \
    -e 's/aws ivs-realtime/local-ivs-realtime/g' \
    -e 's/aws ivs/local-ivs/g' \
    my-script.sh
```

(Note the order: replace `aws ivs-realtime` *before* `aws ivs` so the prefix
match doesn't clobber it.)

## Examples

```bash
# Create a channel and capture its ARN
ARN=$(local-ivs create-channel --name "my-channel" | jq -r '.channel.arn')

# Inspect it
local-ivs get-channel --arn "$ARN"

# Mint a participant token for a stage
local-ivs-realtime create-participant-token \
    --stage-arn "$STAGE_ARN" \
    --capabilities PUBLISH SUBSCRIBE \
    --user-id alice \
    --duration 60

# Tear down
local-ivs delete-channel --arn "$ARN"
```

## Implementation notes

- Zero runtime dependencies outside the workspace `@local-ivs/sdk-shim`.
- Pure ESM, requires Node 18+ for native `fetch`.
- Argument parsing is hand-rolled in `src/util.js` (no commander/yargs).
