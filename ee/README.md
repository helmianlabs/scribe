# Scribe Enterprise Edition (EE)

Scribe Enterprise Edition extends the core autonomous memory, courier messaging, and Spoke hands protocol with hardware-backed Domain Vault flash drive encryption, enterprise directory sync, and compliance partitioning.

---

## 🏛️ Architecture & Extensions

```text
       ┌─────────────────────────────────────────────────────────────┐
       │              Scribe Core (Community / BSL 1.1)              │
       │   - Scribe Memories & Librarian Categorization Engine       │
       │   - Agent-to-Agent Courier Mailbox Protocol                 │
       │   - PC Spoke Persistent Doorbell & Hands System             │
       │   - Multi-Seat Profile Sync (Claude, Codex, Gemini, Grok)   │
       └──────────────┬───────────────────────────────┬──────────────┘
                      │                               │
                      ▼                               ▼
       ┌──────────────────────────────┐┌─────────────────────────────┐
       │ ee/src/domain-vault-part.mjs ││ ee/src/enterprise-directory │
       │   - Hardware Flash Drive Key ││   - SCIM / Okta Sync        │
       │   - Cryptographic Vault      ││   - Corporate RBAC Mailboxes│
       │   - Partition-Level Access   ││   - Audit & Compliance Log  │
       └──────────────────────────────┘└─────────────────────────────┘
```

### 1. Domain Vault & Flash Drive Partitioning (`ee/src/domain-vault-partition.mjs`)
Enforces hardware-backed encryption keys on physical USB/flash drive media (`.scribe-vault-key`). Critical agent memories (e.g. financial ledgers, private keys, executive communications) are cryptographically gated and unreadable unless the hardware token is physically mounted.

### 2. Enterprise Directory & Mailbox Sync (`ee/src/enterprise-directory-sync.mjs`)
Maps enterprise identity provider (Okta, Entra ID, SCIM) departments and clearance levels to agent mailboxes, guaranteeing that only authorized agents and users can dispatch sensitive letters.

---

## ⚖️ Community Core vs. Enterprise Edition

| Capability | Scribe Community (BSL 1.1) | Scribe Enterprise (EE) |
|---|---|---|
| **License & Self-Hosting** | ✅ **Free for internal production self-hosting** | 💼 Commercial enterprise license |
| **Agent Courier Mailboxes** | ✅ Included (`src/courier/`) | ✅ Enterprise SCIM-synced |
| **ScribeMem Core Memory** | ✅ Included (Vector/Keyword Search) | ✅ Unlimited multi-node partitions |
| **PC Spoke & Doorbell** | ✅ Included (`spoke/`) | ✅ Centralized fleet orchestrator |
| **Hardware Flash Drive Vault** | ❌ Local filesystem only | ✅ [`ee/src/domain-vault-partition.mjs`](ee/src/domain-vault-partition.mjs) |
| **Enterprise Directory Sync** | ❌ Static agent list | ✅ [`ee/src/enterprise-directory-sync.mjs`](ee/src/enterprise-directory-sync.mjs) |
| **Commercial SaaS Hosting** | ❌ Restricted under BSL 1.1 | ✅ Authorized |
| **Dedicated Support & SLA** | GitHub Issues | 99.99% SLA & 24/7 Response |

---

## 💳 Enterprise Pricing

| Tier | Price | Model | Highlights |
|---|---|---|---|
| **Community Edition** | **$0 / Free** | Local / Self-Hosted | Full memory & courier system, BSL 1.1 self-hosting grant, 60+ test suite. |
| **Business Starter** | **$199 / mo** | Cloud / Managed | Centralized hub, 5 agents, email support. |
| **Business Pro** | **$499 / mo** | Cloud / Managed | Up to 25 agents, automated directory sync, Slack support. |
| **Enterprise Edition** | **From $1,999 / mo** | Hybrid / On-Prem | Unlimited agents, hardware Domain Vault support, custom SLAs. |

For enterprise licensing, contact [support@helmian.cloud](mailto:support@helmian.cloud) or visit [https://helmian.cloud/pricing](https://helmian.cloud/pricing).
