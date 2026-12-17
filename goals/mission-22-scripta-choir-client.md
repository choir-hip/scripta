---
definition_version: 7
readiness: drafted
review:
  reviewer: none
  frozen_ref: none
  verdict: none
  evidence_ref: none

start:
  captured_at: "2026-12-16T00:00:00-05:00"
  source:
    canonical_ref: "main f8b1a264aa6889723bbfd10068132e77cd0eb864"
    deploy_identity: unknown
  worktrees:
    - path: "."
      status: dirty
      class: user_wip
      owner: the owner
      touch: forbidden
      recovery: "leave the four untracked owner research paths in place (docs/reports/wireguard-vpn-research-2026-10-30.md, docs/vpn-wireguard-research-2026-10-30.md, reports/, research_notes/); do not include them in mission 22 commits"
    - path: "goals/mission-22-scripta-choir-client.md"
      status: dirty
      class: goal_candidate
      owner: this mission's authoring pass
      touch: goal_owned
      recovery: "reviewed as the M22 goal file; commit only as part of the docs cleanup slice"

finish:
  deliver: >-
    An operating, iterative Scripta-Choir client loop proved on real components:
    Scripta accounts convert to or link with Choir accounts; a user's Scripta
    computer is a Choir computer whose files are listable and openable on
    choir.news; Scripta chat works without asking people to track repositories or
    folders and can orchestrate coding agents that make cross-repo changes and
    open PRs to the repository that owns each change; coding agents can drive
    durable Choir desks through the learning-engine protocol over MCP; and each
    Scripta question, publication, citation, and correction feeds a corpus loop
    (Choir search with fallback -> explicit publish -> consensual indexing ->
    citation/credit -> better next answer) instead of a one-way onboarding
    ladder. Private computer files stay private throughout.
  artifact: >-
    (1) A learning-loop record: each experiment cycle's hypothesis, smallest
    real probe, readings, decision, and resulting goal/contract/decision
    updates; (2) an account-conversion design and migration path mapping
    Scripta accounts, organizations, sessions, API keys, and Matrix identities
    to Choir accounts; (3) a Scripta computer realized as a Choir computer with
    stable ComputerID, route identity, files root, checkpoints, and Choir
    privacy boundary; (4) a choir.news file list/open surface for that computer
    with viewers and permission rules, requiring no Scripta-only sync path;
    (5) Scripta chat as a repo-agnostic coding-agent orchestrator on
    Mac/iOS/web with PR/diff/artifact review; (6) harness-as-desk MCP bridge
    over the Choir learning-engine protocol with host/Choir reducer authority
    and driver-independent desk state; (7) the live Choir search/publish/index/
    cite loop in Scripta with consent and provenance; (8) a local Mac
    Choir-computer realization behind the same contract once go-choir's local
    VM work lands.
  acceptance:
    - action: >-
        Experiment cycle E1: with a disposable or linked Choir test account and
        one normalized test computer, have an agent in Scripta create a file,
        then list and open that file on choir.news as that computer's file with
        no Scripta-specific transfer or sync path; inspect indexing to confirm
        the private file was not added to the shared corpus; record every
        coupling/friction point found.
      proves: >-
        The core Scripta-computer <-> Choir-computer <-> choir.news file loop is
        real, not a mock or Scripta-only view, and opening a file is not
        publishing or indexing it.
      evidence_class: "end-to-end browser acceptance on staging-derived test data plus code/route tests and cycle record"
    - action: >-
        Experiment cycle E2: in one Scripta conversation on Mac and iPhone, have
        an agent work across Scripta and go-choir checkouts without the user
        selecting a repository or folder, push branches, and open a PR to the
        repository that owns each change; review and approve from the Scripta
        client; verify no direct push to main occurred; record where the
        workspace/agent model fails or succeeds.
      proves: >-
        Scripta chat is a repo-agnostic human surface for coding-agent
        orchestration and opens changes in the owning repository.
      evidence_class: "dogfood run on a real Scripta/task change with PR links and review receipts plus cycle record"
    - action: >-
        Experiment cycle E3: attach a coding harness to a Choir desk through MCP,
        deliver a task record, receive precommit/report records through the host
        reducer, and replace the harness or model for a second round without
        changing desk identity, grants, or durable records; record protocol and
        driver gaps.
      proves: >-
        Harness-as-desk works with the Choir learning-engine protocol, authority
        remains host-side, and desk state is independent of the driving harness.
      evidence_class: "integration test plus staging/proof transcript through the real reducer and cycle record"
    - action: >-
        Experiment cycle E4: run a real question through the corpus loop: query
        Choir search from Scripta with provider fallback, surface the gap when
        the answer is absent/weak, explicitly publish one grounded Scripta
        document, index it with provenance/consent, retrieve and cite it on the
        next query, record cost/privacy/citation feedback, and confirm an
        unpublished computer file stays absent; feed the observation into the
        next query/ranking/elicitation adjustment.
      proves: >-
        Search, explicit publishing, consensual indexing, and citation feedback
        operate as a repeating learning loop with measured value and privacy
        boundaries, not as a one-way onboarding ladder.
      evidence_class: "route/integration tests, staging acceptance with cited source and recorded before/after readings"
    - action: >-
        Promotion check E5: after E1-E4 evidence, rehearse account conversion and
        real-computer promotion on isolated data; sign in as a converted/linked
        Choir account, verify existing authorized Scripta data and Matrix room
        participation remain reachable, attempt creating a Scripta-only account
        outside Choir identity, and prove restore/rollback of the conversion
        state.
      proves: >-
        Scripta account identity is subordinate to Choir accounts, existing
        authorized data and Matrix chat survive conversion, and promotion to
        real accounts is evidence-gated and reversible.
      evidence_class: "isolated migration rehearsal with restore/rollback receipts and route/integration tests; deployed proof on staging"
    - action: >-
        Conditional probe E6: once go-choir provides a product local guest with
        vsock/files/snapshots/lifecycle, boot a local Mac realization behind the
        Choir computer contract, resolve it through Choir route identity, and
        open its files on choir.news.
      proves: >-
        Local Scripta/Choir computers use the same contract as remote ones and
        require no Scripta-only filesystem surface.
      evidence_class: "blocked on go-choir local VM work; not claimed until that work exists and the probe runs"
  rollback: >-
    Each experiment cycle lands independently and is revertible by git revert.
    Disposable/test identities and computers are discarded when a cycle ends.
    Account conversion and real-computer promotion stay non-destructive
    (dual-run/mapping) until owner approval, with existing Scripta accounts and
    data preserved. A computer normalization slice can be rolled back to the
    existing workstation SSH/snapshot adapter. File exposure on choir.news is
    owner-scoped with explicit revoke; no published/indexed content is created
    by rollback.
  landing:
    required: true
    environment: "staging (Scripta client + Choir platform test accounts/computer; production account conversion gated separately)"
    required_receipts: [pushed_commit, ci, deploy, environment_identity, deployed_acceptance]

value:
  better_means: >-
    Reducing the divergence between Scripta and the Choir platform through fast
    end-to-end learning cycles: each cycle connects real Scripta and Choir
    components, exposes hidden identity/computer/files/desk/corpus coupling, and
    increases what the client can do without a parallel identity, computer, or
    corpus stack. The goal is not to ship a predetermined sequence of features,
    but to learn which integration makes people's work cheaper, more private,
    and more connected to the shared graph.
  goodharting_would_be: >-
    Producing a stage-completion ledger, diagrams, or disconnected demos instead
    of an end-to-end loop whose readings can falsify the next move; calling
    Scripta a Choir client while keeping Scripta-only accounts or a Scripta-only
    VM/filesystem path; exposing private computer files to choir.news or the
    index by default; asking the user to pick a repository per thread; claiming
    local Mac VM support from a kernel-only boot; letting an in-VM MCP server or
    coding harness hold reducer authority; showing bot prose as human chat; or
    treating a mocked file route as proof that choir.news can open real computer
    files.

homotopy:
  realism_axis: >-
    An iterative loop over the real current Scripta installation and Choir
    deployment: each cycle starts from the actual state, adds the thinnest real
    end-to-end path (disposable Choir identity/computer -> Scripta workspace ->
    file openable on choir.news -> coding PR/review -> desk record -> publish/
    search/cite feedback), reads what breaks, updates this goal's conjecture and
    decisions, and thickens the same loop. The local vfkit/Apple
    Virtualization realization enters the same loop when go-choir provides the
    product guest, vsock/files, snapshots, and lifecycle. No mock VM, fake
    account system, or placeholder file surface can survive into the final
    state.

boundaries:
  mutation_class: >-
    green for this goal file and docs cleanup; yellow for contract/design and
    adapter code; orange for Scripta chat coding-orchestration UI, file-viewer
    integration, and search/publish/index projection; red for account
    conversion, Choir-computer cutover/route identity, choir.news file exposure
    across identity boundaries, harness-as-desk reducer/actuator authority, and
    local VM backend work. No black.
  authority_sources:
    - "Owner direction (2026-12-16): 'we will convert scripta accounts to choir accounts as well. there is considerable work to do to merge scripta as a client of the choir platform.'"
    - "Owner direction (2026-12-16): 'the point of making the scripta computer a choir computer is so that you can see its filesystem and open its files on choir.news.'"
    - "Owner direction (2026-12-16): Scripta chat is the initial desktop/mobile wedge; replace T3 Code with Scripta as an orchestrator of coding agents; harness-as-desk / Scripta-as-desk over MCP; threads are not coupled to a repo/folder."
    - "Owner direction (2026-12-16): Choir-backed search, explicit publishing, and indexing published content as gradual onboarding; Choir web frontend, autoradio, and Scripta chat become nodes in the Choir graph."
    - "Owner direction (2026-12-17): 'we should refactor it from a ladder to an iterative learning experiment.'"
    - "Sibling-repo reference: go-choir docs/design/mike-as-a-chat-client-of-a-choir-computer-2026-12-01.md (service machine now, app/appagent inside computer later; UI embedded in choir.news and standalone)."
    - "Sibling-repo reference: go-choir docs/design/coding-agent-desk-over-mcp-2026-11-09.md and docs/evidence/coding-agent-desk-step0-probes-2026-11-10.md."
    - "Sibling-repo reference: go-choir docs/computer-ontology.md."
    - "Repository rules: AGENTS.md, docs/backend-architecture.md, docs/design-system.md, docs/ci.md."
    - "Mission 21 owner rulings (human-only federated chat, artifact-only agent embeds) remain in force."
  must_preserve:
    - "Human Matrix/group chat stays human-only; agent output remains structured URL-addressed artifact embeds, never human-posted chat prose or @tag bot summons (Mission 21)."
    - "A private computer file stays private: opening it on choir.news is not publishing or corpus-indexing it; indexing requires explicit publication/consent."
    - "Agents push branches and open PRs only; no direct pushes to main; each PR targets the repository that owns the change."
    - "Desk authority and grants stay host/Choir-side at the reducer; the in-capsule or in-VM MCP translator is untrusted and carries no credentials."
    - "Reuse Choir identity, computer lifecycle, route identity, files, and corpus contracts; do not grow a second identity/VM/corpus stack in Scripta."
    - "Do not claim local Mac VM support until the go-choir product guest, vsock/files, snapshots, and lifecycle are actually proved."
    - "Experiments use disposable or explicitly consented test accounts/computers until the promotion check passes; no irreversible migration from a demo."
    - "Leave the four untracked owner research paths in place; do not delete old mission evidence; mark superseded files instead."
  excluded:
    - "Running full account/data migration before a rehearsed, non-destructive mapping is reviewed and authorized"
    - "Building the local Mac hypervisor product guest in the initial cycles; it is a dependent workstream behind remote Choir-computer normalization"
    - "Replacing Mission 21's federated human group chat or rewriting its landed crypto/chat work"
    - "Direct agents to merge PRs observed by a human/owner or write to main"
    - "Making unpublished user documents or computer files globally searchable"
    - "Treating sequential station completion as success without a per-cycle reading that changes the next move"
    - "Claiming a stage from a code-present mock or local test without the named deployed proof"
  protected_surfaces:
    - "backend/src/modules/auth/ and Matrix identity bridge (account conversion and session/device mapping)"
    - "backend/src/lib/workstation/ and infra/workstation/ (computer adapter, files, snapshots, guest image)"
    - "backend/src/modules/documents/ and backend/src/modules/publications/ (document versions, sharing, publish boundary)"
    - "backend/src/modules/chat/engine/ and streaming/tool gates (shared-thread and personal-tool fences)"
    - "go-choir computer lifecycle/reducer/files API/route identity consumed through contracts, not patched around from Scripta"
    - "Scripta staging/deployment configs and any Choir staging accounts/credentials (owner-gated spends/deploys)"

stations:
  - id: E0
    name: baseline map and learning-loop protocol
    scope: >-
      Finish the docs cleanup. Read the real current go-choir account, computer
      files/route, and desk APIs against Scripta's auth, Matrix bridge,
      workstation adapter, and chat tools. Define the cycle record (hypothesis,
      smallest probe, observation, decision, carry-forward) and set up a
      disposable Choir test account/computer and evidence location. No product
      build or migration. Hypothesis: the unknown coupling lives at the
      identity/route/files boundary and can be mapped before choosing a build.
    class: green
    review: none
    depends_on: []
    carrier: "working tree; docs/reports/mission-22/{README.md,E0-baseline-map-2026-12-17.md} + uncommitted docs cleanup (no commit yet)"
    status: working
  - id: E1
    name: thin vertical loop — Choir account/computer to choir.news file
    scope: >-
      Hypothesis: one disposable Choir identity and one normalized Scripta test
      computer can expose a real file on choir.news end to end without a
      Scripta-only sync path. Probe: convert/link a disposable test mapping,
      normalize one test computer as a Choir computer (ComputerID, files root,
      route identity, privacy boundary), have a Scripta agent create a file, and
      open it on choir.news while checking index exclusion. Read: route/auth/
      file-viewer breaks, missing external APIs, hidden Postgres/files coupling.
      Decision rule: if the loop cannot be made real without changing Choir
      contracts, update the goal/conjecture and schedule the contract change
      before adding other surfaces.
    class: red
    review: two seats
    depends_on: [E0]
    carrier: "working tree: backend/src/modules/choir/*, go-choir/scripts/mission-22/choir-fixture, scripts/mission-22/run-e1-local-fixture.sh; local fixture + staging test-account evidence in docs/reports/mission-22/evidence/"
    status: working
  - id: E2
    name: repo-agnostic coding orchestration loop
    scope: >-
      Hypothesis: users can work from one Scripta conversation without choosing
      a repository/folder while agents manage repo routing and open PRs to the
      owning repo. Probe: on Mac and iPhone, run a real coding task across
      Scripta and go-choir checkouts; surface diff/PR review and approvals in
      the thread; use the current workstation adapter until E1 replaces it, then
      re-run on the normalized Choir computer. Read: workspace/agent/UX failures
      and any need for repo bookkeeping. Decision rule: if the thread still needs
      repo selection or the PR flow is not reviewable, fix that before claiming
      a T3 replacement. This probe may run in parallel with E1 after E0.
    class: orange
    review: one seat
    depends_on: [E0]
    carrier: "working tree: backend/src/modules/code/*, chat code tools/approvals, scripts/mission-22/run-e2-code-orchestration-probe.sh; local disposable probe evidence in docs/reports/mission-22/evidence/e2-code-orchestration.json"
    status: working
  - id: E3
    name: harness-as-desk MCP loop
    scope: >-
      Hypothesis: a coding harness attached over MCP can drive a durable Choir
      desk under the learning-engine protocol with host reducer authority and a
      swappable driver. Probe: deliver a task record to one harness desk,
      receive precommit/report/ask/reply/complete records through the real
      reducer, then swap harness/model for a second round with desk identity,
      grants, and records unchanged. Read: protocol/transport/auth gaps and
      subscription-driver constraints. Decision rule: if MCP forwarding or host
      authority leaks, fix the boundary before wiring more harnesses. May run in
      parallel with E1/E2 after E0.
    class: red
    review: two seats
    depends_on: [E0]
    carrier: "go-choir working tree: internal/agentcore/desk_mcp_host.go (incl. completion gate), capsule control socket + GrantedSourcePatch, claudedelegate ArgsWithDeskMCP, guest packaging; local evidence in docs/reports/mission-22/evidence/e3-desk-mcp-production-wiring.json and e3-completion-gate.json"
    status: working
  - id: E4
    name: corpus learning loop — search, publish, index, cite, update
    scope: >-
      Hypothesis: a repeating loop makes future answers cheaper/more private and
      improves the corpus through explicit publication and citation feedback.
      Probe: ask a real question from Scripta; query Choir search with provider
      fallback; when the answer is missing/weak, elicit explicit publication of
      one grounded Scripta document; index it with provenance/consent; retrieve
      and cite it on the next query; record cost/privacy/citation feedback and
      adjust ranking/elicitation for the next cycle; verify private computer
      files stay excluded. Read: hit rate, provider calls avoided, citation
      correctness/credits, consent friction. Decision rule: if the loop adds
      cost or leaks privacy without better answers, change the elicitation/
      ranking or stop that path. May start after E0 with test publications and
      coordinate with E1 for computer-file publication.
    class: orange
    review: one seat
    depends_on: [E0]
    carrier: "scripta working tree: lib/search ChoirAdapter/searchWithCorpusFallback + choir.corpus consent handoff, receipt migration/verification, publish_to_corpus chat tool and consent UI card; go-choir working tree: platform scripta handoff receiver mapped to PublishTexture/index, proxy route, canonical publish/search span id; local Vitest/Postgres platform/proxy tests; evidence in docs/reports/mission-22/evidence/e4-*.json"
    status: working
  - id: E5
    name: account conversion and promotion safety check
    scope: >-
      Hypothesis: after E1-E4 evidence, a non-destructive conversion/linking of
      Scripta accounts, organizations, sessions, API keys, and Matrix identities
      to Choir accounts can preserve authorized data and room participation.
      Probe: rehearse on isolated data; verify sign-in, data access, Matrix
      identity/room continuity, Scripta-only-account refusal, and
      restore/rollback. Read: migration gaps and irreversible steps. Decision
      rule: only after this evidence and owner ratification may real accounts/
      computers be converted; otherwise keep test/dual-run mappings. No
      production migration before owner ratification.
    class: red
    review: two seats
    depends_on: [E1, E2, E3, E4]
    carrier: none yet
    status: pending
  - id: E6
    name: conditional local Mac Choir-computer probe
    scope: >-
      Hypothesis: a local Mac realization behind Choir's vmbackend seam behaves
      as the same Choir computer contract as remote ones. Probe: once go-choir
      provides a product guest with vsock/files, snapshots, and lifecycle, boot
      one local realization, resolve it through Choir route identity, and open
      its files on choir.news. Read: product-guest gaps, performance, lifecycle
      and restore behavior. Decision rule: if the go-choir preconditions are not
      met, keep this probe dormant; do not substitute a kernel-only boot or
      mock. Not a prerequisite for E1-E5.
    class: red
    review: two seats
    depends_on: [E1, E5]
    carrier: none yet
    status: pending

decisions_for_the_owner:
  - id: D-ACCOUNT-CONVERT
    question: "How do existing Scripta accounts convert to Choir accounts?"
    why: "In-place migration, linking to existing Choir accounts, or recreation determines data ownership, sessions, API keys, organization membership, and Matrix identities; a wrong move is hard to reverse."
    options: "Non-destructive link/map first with explicit conversion; in-place migration; recreate accounts and re-grant data"
    default: "Non-destructive link/map first on isolated data, preserving existing Scripta accounts/data and Matrix addresses until a reviewed migration is ratified; no irreversible conversion. Experiment E1 may use disposable test mappings before real accounts."
  - id: D-PLACEMENT
    question: "Is Scripta initially a host-side service machine driving a Choir computer, or an app/appagent inside the Choir computer?"
    why: "Decides whether the near-term work is external command/stream/files APIs or moving the agent loop and Python kernel inside the computer (go-choir 2026-12-01 scoping)."
    options: "Host-side service machine first, in-computer appagent later; move the agent inside now"
    default: "Host-side service machine driving the Choir computer first, while keeping the contract compatible with moving the agent/app inside later. Do not fork the agent runtime in a way that blocks the inside shape."
  - id: D-DOCS-MODEL
    question: "How do Scripta's Postgres document versions and project documents relate to files in the Choir computer?"
    why: "Projects govern human sharing/authorization while the filesystem is the working layer; canonical state cannot silently diverge."
    options: "Computer files are the working copies mirrored/projected from Scripta documents; computer files become canonical with Scripta indexing them; keep them separate with explicit publish"
    default: "Computer files are the working layer and Scripta keeps its version/sharing authority for now, with an explicit projection/mapping design before any migration; no duplicate hidden source of truth."
  - id: D-FILE-ACCESS
    question: "Who may list/open a computer's files on choir.news and how are private files separated from published ones?"
    why: "Opening files on choir.news crosses identity, routing, sharing, and privacy boundaries; it must not equal publication or indexing."
    options: "Owner/authorized org members only with opt-in share links; public-by-default; computer-owner-only first"
    default: "Owner and explicitly authorized org members only; private files stay out of the corpus/index; publication/citation is a separate explicit action."
  - id: D-MATRIX-MAP
    question: "How do converted Choir accounts map to existing Scripta Matrix identities and opaque room addresses?"
    why: "Preserving room membership and device verification while changing sign-in is required for Mission 21 chat continuity."
    options: "Keep existing Matrix identities and bridge the Choir account to them; migrate/recreate Matrix identities"
    default: "Keep existing Matrix identities and room addresses stable; bridge Choir account identity to the existing Matrix identity with a verified mapping. Do not break or recreate rooms in the first conversion."
  - id: D-HARNESS-DRIVER
    question: "Which coding-agent harness drives the first Choir engineering desk?"
    why: "Subscription terms, MCP/client support, and auth differ by harness; picking one early can bias the protocol or lock the desk to a provider."
    options: "Claude Code first; one harness chosen by measured MCP/wake support; support multiple in parallel"
    default: "Pick the smallest harness that proves MCP desk records and stdin wake, behind the desk protocol; keep the driver swappable and do not make any one provider's subscription a required dependency."
  - id: D-LOCAL-VM
    question: "When does local Mac Choir-computer support start?"
    why: "go-choir's local VM work is not close (kernel/vfkit probe only); blocking the client convergence or T3 replacement on it delays the useful remote slice."
    options: "After remote normalization and dogfooding prove the contract; in parallel now; before remote"
    default: "After remote Choir-computer normalization and the first coding-orchestration dogfood slice; local VM remains a dependent workstream behind the same contract."
  - id: D-EXPERIMENT-PROMOTION
    question: "What evidence authorizes moving experiments from disposable accounts/computers/files to real users and data?"
    why: "The mission is now an iterative learning experiment; each cycle may succeed locally without proving conversion, privacy, or rollback safe for real accounts and documents."
    options: "Per-cycle incremental promotion with reversible rollback; one promotion gate after E1-E4 and owner review; promote as soon as a test passes"
    default: "No irreversible promotion until E1-E4 have evidence, E5's conversion rehearsal passes on isolated data, two-seat review is complete, and the owner ratifies; each real-data expansion must remain reversible and explicitly scoped. Disposable/test objects are preferred until then."

owner_rulings:
  - on: "2026-12-16"
    decision: "D-CLIENT"
    said: "we will convert scripta accounts to choir accounts as well. there is considerable work to do to merge scripta as a client of the choir platform"
    read_as: "Scripta is to become a client of the Choir platform, including converting Scripta accounts to Choir accounts; this is a substantial integration effort, not a thin label change."
  - on: "2026-12-16"
    decision: "D-COMPUTER-FILES"
    said: "the point of making the scripta computer a choir computer is so that you can see its filesystem and open its files on choir.news"
    read_as: "The Scripta computer must be a real Choir computer whose files are visible and openable through choir.news, without a Scripta-specific file-access path."
  - on: "2026-12-16"
    decision: "D-THREAD"
    said: "what i dont care for about t3 code is that, like other coding agents, it couples the thread with a repo/folder. obviuosly the filesystem is at the hierarchy and you have broad privileges anyway. scripta doesnt need to ask the user to keep track of the filesystem"
    read_as: "A Scripta conversation is not bound to one repository or folder; the computer filesystem is broad workspace access, and the agent keeps track of which repo a change belongs in and opens PRs there."
  - on: "2026-12-16"
    decision: "D-DESK"
    said: "one key idea is 'scripta as desk' ... a form of 'harness as desk' ... an mcp in claude acp, antigravity acp, etc which allows it to receive and send messages from and to other choir desks (in the choir learning engine protocol). this then enables using your subscription as what powers key desks like engineering. which then enables scripta to be the onramp for choir-in-choir."
    read_as: "Scripta exposes and drives durable Choir desks; coding-agent harnesses attach over MCP and use their subscriptions while speaking the learning-engine protocol, with the desk identity/state durable across driver changes."
  - on: "2026-12-16"
    decision: "D-WEDGE"
    said: "we should look to get to a state in a few days where we replace t3 code with scripta, and use scripta as an orchestrator of coding agents ... maybe the scripta chat app, not the autoradio or choir.news apps, is the natural desktop app initial wedge?"
    read_as: "The Scripta chat app (Mac/iPhone/web) is the initial dev-client wedge and coding-agent orchestrator; autoradio and choir.news are not the first wedge but all three are projections/nodes on the Choir graph."
  - on: "2026-12-16"
    decision: "D-ONBOARDING"
    said: "it starts out as merely a natural optimization on web search, which is both a variable cost and privacy leak, expands by eliciting users to publish, and indexes published content into choir ... the web frontend in go-choir, the autoradio app in go-choir, and this scripta chat app all become nodes in the choir graph"
    read_as: "The corpus loop starts with Choir-index search (with provider fallback), elicits explicit publishing, indexes published content with consent, and returns citations/credits; the three surfaces share the Choir graph."
  - on: "2026-12-17"
    decision: "D-METHOD"
    said: "lets walk throigh the mission. we should refactor it from a ladder to an iterative learning experiment"
    read_as: "Do not treat the mission as a fixed sequence of stages or a one-way onboarding ladder. Refactor it into repeating end-to-end experiment cycles on real components: each cycle states a hypothesis, runs the smallest real probe, records observations, updates the conjecture/plan, and decides whether to deepen, pivot, or stop. Disposable/test objects precede real-account promotion."

now:
  status: working
  slice: >-
    E4 consent elicitation + span normalization: chat can propose
    publish_to_corpus for an exact prepared Scripta document version/hash
    (private interactive turns only), the UI requires an explicit consent
    checkbox and posts session-bound consent to /choir/corpus/publications,
    successful handoffs persist a choir_corpus_publications receipt
    (migration 20261217_02), and ask_inputs responses accept only a stored
    owner/document/version/hash-matching receipt. Go-choir PublishTexture and
    replay now return the canonical retrieval span id used by SearchPublished.
    Local Vitest/typecheck suites and full go-choir platform/proxy tests pass;
    no live deploy, browser flow, staging migration or corpus metrics yet.
  source_ref: "scripta main f8b1a264 + go-choir main 2a6bea4c9 plus uncommitted working trees"
  deploy_identity: unknown
  candidate:
    id: E4-chat-consent-and-span-normalization
    state: rehearsing
    ref: "Scripta and go-choir working trees: publish_to_corpus tool, consent card, receipt migration/verification, canonical span ids"
    base: "go-choir 2a6bea4c9 + scripta f8b1a264"
    digest: none
    scope:
      - "backend/src/modules/choir/choir.corpus.ts"
      - "backend/src/modules/choir/choir.routes.ts"
      - "backend/src/modules/choir/choir.service.ts"
      - "backend/src/modules/choir/__tests__/choir.corpus.test.ts"
      - "backend/src/modules/choir/__tests__/choir.routes.test.ts"
      - "backend/migrations/20261217_02_choir_corpus_publications.sql"
      - "backend/schema.sql"
      - "backend/src/modules/chat/engine/tools/corpusPublishTools.ts"
      - "backend/src/modules/chat/engine/tools/toolSchemas.ts"
      - "backend/src/modules/chat/engine/tools/toolDispatcher.ts"
      - "backend/src/modules/chat/engine/streaming.ts"
      - "backend/src/modules/chat/engine/contextBuilders.ts"
      - "backend/src/modules/chat/engine/requestValidation.ts"
      - "backend/src/modules/chat/engine/__tests__/corpusPublishRequests.test.ts"
      - "backend/src/modules/chat/engine/__tests__/streamingPersonalToolFence.test.ts"
      - "packages/contracts/index.d.ts"
      - "frontend/src/app/components/assistant/CorpusPublishRequestField.tsx"
      - "frontend/src/app/components/assistant/AskInputPopup.tsx"
      - "frontend/src/app/components/assistant/AskInputPopup.corpusPublish.test.tsx"
      - "frontend/src/app/components/assistant/message/EventBlocks.tsx"
      - "frontend/src/app/lib/assistantTurnStream.ts"
      - "frontend/src/app/lib/mikeApi.ts"
      - "go-choir/internal/platform/scripta_corpus_handoff.go"
      - "go-choir/internal/platform/service.go"
      - "go-choir/internal/platform/scripta_corpus_handoff_test.go"
      - "go-choir/internal/proxy/platform_scripta_corpus.go"
      - "backend/.env.example"
  conjecture:
    id: GC-1
    calibration_claim: "none (this repository has no docs/calibration/claude-ledger.md)"
    claim: >-
      An iterative end-to-end loop over real Scripta and Choir components can
      converge on a Scripta client where Choir accounts, a Choir computer whose
      files open on choir.news, repo-agnostic Scripta chat as coding-agent
      orchestrator, harness-over-MCP desks, and a search/publish/index/cite
      corpus loop compose without maintaining a second identity, VM, or corpus
      stack in Scripta.
    test: >-
      Each cycle's smallest real probe: E1 opens a Scripta-created computer file
      on choir.news under a disposable/linked Choir account with no index leak;
      E2 runs a repo-agnostic coding task across both checkouts and opens PRs
      without user repo selection; E3 completes a desk round through the real
      reducer and swaps driver with records intact; E4 runs query -> publish ->
      index -> cite -> next query with measured cost/privacy/citation feedback;
      E5 rehearses reversible account conversion on isolated data. Each probe's
      reading changes the next move or stops a weak path.
    edge: resource
    delta_o: >-
      The smallest observer upgrade is one disposable Choir account plus one
      normalized Scripta test computer wired to choir.news and the real desk
      reducer, with a standard cycle-record template; this reveals the hidden
      coupling between Scripta's Postgres projects/documents/auth and Choir's
      files/identity/route model before broad migration.
    scope_if_supported: >-
      Architectural viability of the Scripta-client convergence and the
      remote-computer first loop; not a claim about local Mac VM readiness,
      provider subscription terms, or safe wholesale account migration.
    status: testing
    evidence_refs:
      - "docs/reports/mission-22/E1-local-fixture-and-staging-test-account-2026-12-17.md"
      - "docs/reports/mission-22/E1-agent-turn-2026-12-17.md"
      - "docs/reports/mission-22/E1-durable-links-and-workspace-sync-2026-12-17.md"
      - "docs/reports/mission-22/E1-postgres-links-rehearsal-2026-12-17.md"
      - "docs/reports/mission-22/E1-choir-client-handoff-contract-2026-12-17.md"
      - "docs/reports/mission-22/E1-scripta-choir-handoff-2026-12-17.md"
      - "docs/reports/mission-22/E1-logged-out-choir-conversion-2026-12-17.md"
      - "docs/reports/mission-22/E2-repo-agnostic-code-orchestration-2026-12-17.md"
      - "docs/reports/mission-22/E3-desk-mcp-production-wiring-2026-12-17.md"
      - "docs/reports/mission-22/E3-completion-gate-2026-12-17.md"
      - "docs/reports/mission-22/E4-choir-corpus-search-probe-2026-12-17.md"
      - "docs/reports/mission-22/E4-corpus-publication-handoff-2026-12-17.md"
      - "docs/reports/mission-22/E4-choir-corpus-receiver-2026-12-17.md"
      - "docs/reports/mission-22/E4-chat-consent-and-span-normalization-2026-12-17.md"
      - "docs/reports/mission-22/evidence/e1-logged-out-choir-conversion-stack.json"
      - "docs/reports/mission-22/evidence/e2-code-orchestration.json"
      - "docs/reports/mission-22/evidence/e3-desk-mcp-production-wiring.json"
      - "docs/reports/mission-22/evidence/e3-completion-gate.json"
      - "docs/reports/mission-22/evidence/e4-choir-corpus-search-probe.json"
      - "docs/reports/mission-22/evidence/e4-corpus-publication-handoff.json"
      - "docs/reports/mission-22/evidence/e4-choir-corpus-receiver.json"
      - "docs/reports/mission-22/evidence/e4-chat-consent-and-span-normalization.json"
      - "docs/reports/mission-22/evidence/e1-local-fixture.json"
      - "docs/reports/mission-22/evidence/e1-local-agent-turn.json"
      - "docs/reports/mission-22/evidence/e1-local-agent-turn-link.json"
      - "docs/reports/mission-22/evidence/e1-staging-test-account.json"
      - "docs/reports/mission-22/evidence/e1-staging-agent-turn.json"
      - "docs/reports/mission-22/evidence/e1-staging-agent-turn-link.json"
      - "docs/reports/mission-22/evidence/e1-staging-search-check.json"
      - "docs/reports/mission-22/evidence/e1-staging-agent-search-check.json"
      - "docs/reports/mission-22/evidence/e1-staging-agent-search-check-link.json"
      - "docs/reports/mission-22/evidence/e1-postgres-link-rehearsal.json"
      - "go-choir docs/design/mike-as-a-chat-client-of-a-choir-computer-2026-12-01.md"
      - "go-choir docs/design/coding-agent-desk-over-mcp-2026-11-09.md"
      - "go-choir docs/design/coding-agent-desk-station-2026-11-10.md"
      - "go-choir docs/evidence/coding-agent-desk-step0-probes-2026-11-10.md"
      - "goals/mission-13-workstation-vms.md"
      - "goals/mission-16-documents-in-workstation.md"
      - "docs/architecture-repair-plan-2026-10-28.md"
  decision:
    what: >-
      Scripta becomes a client and human surface of the Choir platform: Choir
      accounts, per-user Choir computers whose files open on choir.news, Scripta
      chat as a repo-agnostic desk/coding-agent orchestrator, harness-as-desk
      over MCP with host reducer authority, and a repeating search -> publish ->
      index -> cite corpus loop across the shared Choir graph, developed through
      evidence-gated experiment cycles rather than a fixed ladder.
    kind: architecture
    status: settled
    evidence_ref: "owner_rulings 2026-12-16 and 2026-12-17 in this goal file"
    owner_ratification_ref: "Owner direction in conversation, 2026-12-16 and 2026-12-17 (quoted in owner_rulings)"
  belief:
    believed_state: >-
      E1 has live-GoTrue logged-out conversion/session and durable handoff
      slices; E2 has local repo routing/reviewed-PR substrate; E3 has host MCP
      wiring plus local completion-gate checks/diff-pin/Jev read; E4 now has
      Scripta corpus search/fallback/citation, consent-gated document handoff
      and Choir receiver, chat/UI explicit consent elicitation with stored
      receipt verification, and one canonical publish/search span id, proven by
      local suites plus full go-choir platform/proxy tests. E1 browser proof, E2
      real GitHub/Mac-iPhone flow, E3 live capsule/Jev round and driver swap, E4
      live deployment/browser flow/corpus metrics, and E6 remain unproved.
    main_uncertainty: >-
      Whether a deployed Choir endpoint and disposable test account produce the
      same consent/receipt/span behavior end to end, and what measured hit rate,
      provider calls avoided, citation correctness and consent friction the
      corpus cycle shows; E1/E3 live gates still need owner/staging actions.
    next_observation: >-
      Deploy to a disposable/staging Choir environment with a test account, run
      a real chat publish_to_corpus confirmation and query -> publish -> index
      -> cite -> next-query measurement, including private-file exclusion and
      cost/citation feedback; request Choir auth review/deploy + converted test
      account for E1 and live environment/authorization for E3.
  blocker_or_risk: >-
    Mission is drafted, not reviewed or executable. Eight open decisions carry
    conservative defaults; account conversion and choir.news file exposure are
    red surfaces needing two-seat review and owner gates; local Mac VM (E6) is
    blocked on go-choir product guest work and is not claimed. E4 consent card,
    receipt verification and span normalization are local-test only: no live
    deploy, browser session, applied staging migration or real corpus metrics
    exist; migration 20261217_02 needs owner/deploy authorization before any
    remote apply. E3 live capsule/paid Jev and E2 real GitHub/Mac flow are
    unproved. The go-choir client auth handoff is unreviewed red auth in the
    working tree and no converted account browser proof exists. No live account
    migration, staging migration, deploy, spend, or production change was
    performed.
  next_action: >-
    With owner authorization, deploy to a disposable/staging Choir environment
    and run a real chat publish_to_corpus consent + query -> publish -> index ->
    cite -> next-query measurement with private-file exclusion and corpus
    metrics; request Choir auth review/deploy plus converted/passkey test
    account for E1 and live environment/authorization for E3; E2 real GitHub/Mac
    flow and E6 remain later.

weak_measures:
  - name: "Cycle time from hypothesis to real end-to-end reading"
    kind: weak_signal
    baseline: unknown
    desired: "short enough that a cycle's reading changes the next move"
    decision_use: "Steers scoping of each experiment and identifies over-large probes"
    cannot_prove: "That the loop generalizes to real users or safe promotion"
  - name: "Number of assumptions/conjectures revised or falsified per cycle"
    kind: weak_signal
    baseline: unknown
    desired: "at least one decision-relevant reading per cycle"
    decision_use: "Detects stage-completion theater with no learning; triggers pivot or goal update"
    cannot_prove: "That the surviving design is correct or deployed"
  - name: "Number of Scripta-only identity/VM/file paths remaining"
    kind: gate
    baseline: unknown
    desired: "decreasing toward zero as contracts converge"
    decision_use: "Checks whether the client merge is actually converging rather than adding adapters forever"
    cannot_prove: "That choir.news can open real files under correct permissions without the acceptance action"
  - name: "Corpus loop readings: provider searches avoided, citation correctness, consent friction"
    kind: weak_signal
    baseline: unknown
    desired: "more answers from Choir index with verified citations and less third-party exposure without worse answers"
    decision_use: "Changes ranking/elicitation/publishing prompts or drops a loop that adds cost without better answers"
    cannot_prove: "Product-market fit or long-run corpus quality by itself"

---

# Mission 22: Scripta as a client of the Choir platform

Drafted 2026-12-16 and refactored into an iterative learning experiment on
2026-12-17 from the owner's direction. This goal file supersedes the active
parts of [Mission 13](mission-13-workstation-vms.md); it is not yet reviewed or
executable.

## The learning loop

This mission is not a ladder of stages to complete in order, and the Choir
onboarding path is not a one-way funnel. It is a repeating experiment loop over
real Scripta and Choir components:

1. **State the hypothesis** that changes the next move (the goal's conjecture or
   a narrower cycle hypothesis).
2. **Run the smallest real probe** that reaches end to end across the boundary
   being learned (for example: disposable Choir account -> Scripta computer ->
   file opened on `choir.news`).
3. **Record the reading** before acting on it: what broke, what was coupled,
   what got cheaper/more private/better, what stayed excluded, and what the
   evidence class is (local test vs deployed proof vs human inspection).
4. **Update the mission**: revise the conjecture, an owner decision, a
   contract, or the next experiment; stop or pivot a weak path rather than
   finishing it for its own sake.
5. **Thicken the same loop** only where the reading says it matters. Parallel
   probes are normal; dependency chains exist only where a real precondition
   exists (for example, local Mac VM waits on go-choir product guest work).

Experiments use disposable or explicitly consented test accounts/computers until
the promotion check passes. No real accounts, documents, or computer state are
migrated from a demo. Every cycle leaves the system usable and records its
evidence in the mission's receipts/belief; there is no separate status dashboard.

## Relationship to other plans

- **Mission 13 (workstation VMs)** is superseded. Its per-employee VM,
  containment/recovery, and no-unique-state instincts remain useful history,
  but its Scripta-owned VM, harness-outside assumption, and documents-outside
  placement are replaced by the Choir computer and Mission 16's
  documents-as-files intent.
- **Mission 16 (documents in the workstation)** carries forward into E1:
  documents and working files should be ordinary files in the Choir computer
  and openable through `choir.news`, not copied through a Scripta-only path.
- **Mission 21 (group chat)** remains an active, separate track. The human-only
  federated rooms and artifact-only agent embeds are preserved; account
  conversion must keep Matrix identities/room participation stable.
- **Architecture repair plan (2026-10-28)** remains the current repair plan for
  existing defects and acceptance checks until its items are reconciled with
  this mission. Nothing in this goal file authorizes reverting its completed
  repairs or skipping its unresolved defects.
- **go-choir scoping** is the sibling-repo input: `docs/design/mike-as-a-chat-client-of-a-choir-computer-2026-12-01.md`,
  `docs/design/coding-agent-desk-over-mcp-2026-11-09.md`,
  `docs/evidence/coding-agent-desk-step0-probes-2026-11-10.md`, and
  `docs/computer-ontology.md`.

## What changes in the product model

Scripta stops being the owner of a parallel platform and becomes a client of
the Choir platform:

- Accounts and organizational membership come from Choir identity.
- The per-user Scripta computer is a Choir computer, with its filesystem
  visible through `choir.news`.
- A conversation is intent/review over a broad workspace, not a session tied to
  one repository or folder; the agent chooses the owning repository for each
  PR.
- Coding agents attach as Choir desk drivers over MCP; subscriptions can power
  desks while desk identity and state remain durable and driver-independent.
- Each Scripta question runs a corpus loop: try the Choir corpus first, fall
  back to provider web search when needed, surface gaps/uncertainty, elicit
  explicit publication of grounded work, index it with consent and provenance,
  return citations/credits, and use the result to improve the next query.
  `choir.news`, autoradio, and Scripta chat are projections over the same graph.

See `goals/README.md` for the status of all plan and mission documents.
