# MQTT Profiler

Continuous MQTT Traffic Recorder & AI Human-Usage Behavior Profiler

Part of the [Pocket Cloud](https://github.com/tekjanson/pocket-cloud-public) heterogeneous cluster ecosystem. Runs both **standalone** (via vendored `vendor/pocket-cloud-sdk` or `@pocket-cloud/sdk`) and **cluster-hosted** via Pocket Cloud (`./scripts/clusterctl apps deploy mqtt-profiler`).

## Quick Start (Standalone)

```bash
# Optional runtime overrides:
# export POCKET_CLOUD_SDK_DIR=/path/to/pocket-cloud-public/shared
# export POCKET_CLOUD_DATA_DIR=~/.cluster/data
# export POCKET_CLOUD_SITE_CONFIG=none
# export CLUSTER_AGENT_URL=http://127.0.0.1:8080

npm start
```

- Default port: `3200` (base path `/mqtt-profiler`)
- Health endpoint: `GET /mqtt-profiler/api/health`

## Verification

```bash
npm test
```
