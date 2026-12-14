---
title: "Closing the Blind Spots: Synthetic Probing, K8s Event Alerting, and Self-Hosted Error Tracking in AxonWall"
description: "Why metrics alone miss silent LDAPS timeouts, fake Ingress certificates, and minified React errors—and how AxonWall's Gatus+ntfy, Alertmanager+vmalert, and GlitchTip plugins close the loop."
pubDate: 2026-12-14
tags:
  - axonwall
  - observability
  - kubernetes
  - gatus
  - ntfy
  - alertmanager
  - glitchtip
  - sre
draft: true
---

Deep telemetry—eBPF flow maps, VictoriaMetrics time-series, NetFlow, and syslog—answers **"why is this slow?"** once you already know something is broken. What it often misses is the **user-facing failure right in front of you**:

- A Kubernetes worker pod SNATing outbound LDAPS traffic (`:636`) to its node IP and getting silently dropped by `nftables` while the database and OpenLDAP server both report 100% green.
- A public HTTPS Ingress missing `spec.tls`, silently serving `Kubernetes Ingress Controller Fake Certificate`.
- An OpenEBS `ClusterRoleBinding` pointing at `kube-system` while the pods run in `openebs`, leaving `CrashLoopBackOff` noise buried in `kubectl get pods`.
- A client-side `Minified React error #441` triggered when a session expires mid-flight without a `401` redirect guard.

To catch these failures in seconds instead of discovering them manually, AxonWall `v0.21.0` adds three opt-in, declaratively compiled monitoring and alerting plugins—all wired directly into `DesiredState` and manageable from **Reporting → Alerting & Status** (`/reporting/alerting`).

## 1. `gatus-ntfy`: Synthetic Blackbox Probing + Self-Hosted Push Alerts

[`gatus-ntfy`](https://github.com/TwiN/gatus) pairs **Gatus** (~20 MB Go binary) with self-hosted **[ntfy](https://github.com/binwiederhier/ntfy)** push notifications (`binwiederhier/ntfy:v2.11.0`).

Rather than hand-maintaining probe lists across multiple files, `compileGatusNtfyBundle()` auto-discovers probes directly from your AxonWall `DesiredState`:

- **Internal Identity & Mesh**: `tcp://<lan-ip>:636` for OpenLDAP LDAPS and `https://mesh.axonwall.com:8444` when Headscale is enabled.
- **HA VIPs & Edge UKI Fleet**: `icmp://` reachability probes for every configured `ha.vrrpInstances` virtual IP and every `fleet.nodes` Edge UKI.
- **K3s Ingresses & TLS Expiry**: `[STATUS] < 400` and `[CERTIFICATE_EXPIRATION] > 168h` checks for every enabled Ingress workload, plus custom endpoints (`https://portal.axonwall.com/login`, `https://townhall.webhosting.coop/signup`, etc.).
- **Alert Routing**: State transitions trigger immediate high-priority push notifications to `http://ntfy.<namespace>.svc.cluster.local/<topic>` (and optional Discord/Slack webhooks) with recovery notices (`send-on-resolved: true`).

## 2. `alert-stack`: Alertmanager + `vmalert` + K8s Event Watcher

Telemetry is only useful if regressions page someone:

- **Alertmanager (`prom/alertmanager:v0.28.1`)**: Groups and deduplicates alerts by `alertname`, `namespace`, and `severity`, inhibits noisy warnings when a critical node/VIP alert fires, and routes to `ntfy` / Discord / Slack.
- **`vmalert` (`victoriametrics/vmalert`)**: Continuously evaluates SLO rules against VictoriaMetrics (`AxonwallNodeDown`, `AxonwallDiskHigh` >85%, `AxonwallPodCrashLooping`, and `AxonwallCertExpiringSoon` <7d).
- **Least-Privilege `k8s-event-watcher` CronJob**: Runs every 5 minutes using an `alpine:3.21` container and a scoped `ServiceAccount` (`get`/`list` on `pods`, `events`, and `cert-manager.io/certificates`) to catch `CrashLoopBackOff`, `ImagePullBackOff`, `OOMKilled`, and unready certificates before users report them.

## 3. `glitchtip`: Sentry-SDK-Compatible Application Error Tracking

[`glitchtip`](https://glitchtip.com/) provides a lightweight, self-hosted Sentry-compatible backend (`glitchtip/glitchtip:v4.2` Web + Celery Worker, `postgres:16-alpine` on `axonwall-zfs-local`, and `valkey:8-alpine`) with `ENABLE_USER_REGISTRATION=False` by default. Point Next.js or Go applications at its DSN to capture full unminified component stacks for frontend crashes and API `500`/`502` exceptions.

## Unified Control Plane

All three plugins compile cleanly from AxonWall's canonical schema (`gatusNtfy`, `alertStack`, `glitchtip`), emit `/etc/axonwall/managed/*_config.json`, `/var/lib/rancher/k3s/server/manifests/axonwall-*.yaml`, and optional Unbound local DNS overrides—and can be toggled and configured from a single UI page at `/reporting/alerting`.
