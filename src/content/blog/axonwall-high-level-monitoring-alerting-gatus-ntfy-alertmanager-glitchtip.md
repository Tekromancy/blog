---
title: "Closing the Blind Spots: Synthetic Probing, K8s Event Alerting, and Self-Hosted Error Tracking in Axonwall"
description: "Why metrics alone miss silent LDAPS timeouts, fake Ingress certificates, and masked React server errors—and how Axonwall's Gatus+ntfy, Alertmanager+vmalert, and GlitchTip plugins close the loop."
pubDate: "2026-12-14"
updatedDate: "2026-12-14"
tags:
  - axonwall
  - observability
  - kubernetes
  - gatus
  - ntfy
  - alertmanager
  - glitchtip
  - sre
author: "Joshua Edward McLaughlin Cox"
heroImage: "67.jpg"
draft: false
---

Deep telemetry—eBPF flow maps, VictoriaMetrics time-series, NetFlow, and syslog—answers **"why is this slow?"** once you already know something is broken. What it often misses is the **user-facing failure right in front of you**:

- A Kubernetes worker pod SNATing outbound LDAPS traffic (`:636`) to its node IP and getting silently dropped by `nftables`, while the database and OpenLDAP server both report 100% green.
- A public HTTPS Ingress missing `spec.tls`, silently serving the `Kubernetes Ingress Controller Fake Certificate`.
- An OpenEBS `ClusterRoleBinding` pointing at `kube-system` while the pods run in `openebs`, leaving `CrashLoopBackOff` noise buried in `kubectl get pods`.
- A production Next.js page dying as `Minified React error #441`—React's mask for "a Server Component threw; the real message is in the server log, find it by digest"—when a session expires mid-render and the throw escapes instead of becoming a `401` redirect.

Metrics won't page you for any of those. Probes, event watchers, and error tracking will. Axonwall's v0.21 line (on `main` now) adds three opt-in, declaratively compiled monitoring and alerting plugins—all wired directly into `DesiredState` and manageable from **Reporting → Alerting & Status** (`/reporting/alerting`). Detection is honest about its latency: probes run every 60s with a failure threshold of 2, so a dead endpoint pages you in a minute or two, not "instantly"—but that's still two minutes instead of next Tuesday's manual discovery.

## 1. `gatus-ntfy`: Synthetic Blackbox Probing + Self-Hosted Push Alerts

[`gatus-ntfy`](https://github.com/TwiN/gatus) pairs **Gatus** (a single Go binary, `twinproduction/gatus:v5.16.0`) with self-hosted **[ntfy](https://github.com/binwiederhier/ntfy)** push notifications (`binwiederhier/ntfy:v2.11.0`).

Rather than hand-maintaining probe lists across multiple files, `compileGatusNtfyBundle()` auto-discovers probes directly from your Axonwall `DesiredState`:

- **Internal Identity & Mesh**: `tcp://<lan-ip>:636` for OpenLDAP LDAPS, and the Headscale server URL (default `https://mesh.axonwall.com:8444`) when Headscale is enabled.
- **HA VIPs & Edge UKI Fleet**: `icmp://` reachability probes for every configured `ha.vrrpInstances` virtual IP and every `fleet.nodes` Edge UKI.
- **K3s Ingresses & TLS Expiry**: `[STATUS] < 400` and `[CERTIFICATE_EXPIRATION] > 168h` conditions for every enabled Ingress workload—the fake-certificate trap above fails the second check a week before users see a browser warning—plus any custom endpoints you declare (a portal login page, a signup form, whatever must never silently die).
- **Alert Routing**: State transitions push to `http://ntfy.<namespace>.svc.cluster.local/<topic>` (with optional Discord/Slack webhooks), and `send-on-resolved: true` means the recovery notice arrives too—no wondering whether the 3 a.m. page fixed itself.

## 2. `alert-stack`: Alertmanager + `vmalert` + K8s Event Watcher

Telemetry is only useful if regressions page someone:

- **Alertmanager (`prom/alertmanager:v0.28.1`)**: Groups and deduplicates alerts by `alertname`, `namespace`, and `severity`, inhibits noisy warnings while a critical node/VIP alert is firing, and routes to `ntfy` / Discord / Slack.
- **`vmalert` (`victoriametrics/vmalert:v1.112.0`)**: Continuously evaluates rules against VictoriaMetrics—`AxonwallNodeDown`, `AxonwallDiskHigh` (>85% root filesystem), `AxonwallPodCrashLooping`, and `AxonwallCertExpiringSoon` (<7d).
- **Least-Privilege `k8s-event-watcher` CronJob**: Runs every 5 minutes in an `alpine:3.21` container under a scoped `ServiceAccount` (`get`/`list` on `pods`, `events`, and `cert-manager.io/certificates`—nothing else) to catch `CrashLoopBackOff`, `ImagePullBackOff`, `OOMKilled`, and unready certificates before users report them. The watcher that can only read is the watcher that can't become the incident.

## 3. `glitchtip`: Sentry-SDK-Compatible Application Error Tracking

[`glitchtip`](https://glitchtip.com/) is a lightweight, self-hosted, Sentry-protocol-compatible error tracker—the plugin runs `glitchtip/glitchtip:v4.2` (web + Celery worker), `postgres:16-alpine` on `axonwall-zfs-local`, and `valkey/valkey:8-alpine`. Registration is fail-closed (`ENABLE_USER_REGISTRATION=False`) by plugin default, where upstream GlitchTip ships it open so the first user can register—on an appliance, the closed default is the only sane one. Point your Next.js or Go Sentry SDK at its DSN—no SDK swap, just a URL—and the `#441` mask above stops being a dead end: the server-side throw lands in GlitchTip with its stack and digest attached, next to your API `500`/`502` exceptions. (Frontend stacks unminify only if you upload source maps; GlitchTip won't invent them.)

## Unified Control Plane

All three plugins compile from Axonwall's canonical schema (`gatusNtfy`, `alertStack`, `glitchtip` sections of `DesiredState`, all default-off) into K3s manifests, with optional Unbound local DNS overrides so `status`, `ntfy`, `alerts`, and `errors` resolve on the LAN—and all three toggle and configure from the single `/reporting/alerting` page. One schema, three sentries, no hand-edited YAML drifting away from the state it was supposed to describe.
