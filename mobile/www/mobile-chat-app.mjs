// Mobile chat UI controller for the signed local Capacitor bundle.
//
// Listens to `chat:server-selected` from `server-select.mjs` and transitions
// cleanly from organisation server selection -> sign-in (with MFA) -> Terms
// consent -> Chats / New Chat / Account workspace without requiring any URL bar.

import {
  clearSavedOrgServerUrl,
  readSavedOrgServerUrl,
} from "./server-select.mjs";
import {
  MobileChatClient,
  isMatrixUserId,
} from "./mobile-chat-core.mjs";

function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      node.setAttribute(k, "");
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
  }
  return node;
}

async function openExternalUrl(url, globalObj = globalThis) {
  const browserPlugin = globalObj?.Capacitor?.Plugins?.Browser;
  if (browserPlugin && typeof browserPlugin.open === "function") {
    await browserPlugin.open({ url });
    return;
  }
  globalObj.open?.(url, "_blank", "noopener,noreferrer");
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export async function mountMobileChatApp(
  doc,
  { globalObj = globalThis, client = null } = {},
) {
  const connectShell = doc.getElementById("connect-shell");
  const appShell = doc.getElementById("chat-app-shell");
  if (!connectShell || !appShell) return null;

  const chat = client ?? new MobileChatClient({ globalObj });

  const ui = {
    view: "connect", // connect | login | mfa | terms | workspace
    tab: "chats", // chats | new | account
    activeRoomId: null,
    busy: false,
    error: "",
    notice: "",
    selectedOrgId: "",
    colleagues: [],
    selectedPeers: [], // [{ user_id, display_name }]
    chatKind: "direct", // direct | group
    groupName: "",
    colleagueQuery: "",
    federatedInput: "",
    devices: [],
    syncTimer: null,
    reportTarget: null, // { roomId, eventId, sender }
  };

  function stopSyncLoop() {
    if (ui.syncTimer !== null) {
      globalObj.clearTimeout(ui.syncTimer);
      ui.syncTimer = null;
    }
  }

  function scheduleSync() {
    stopSyncLoop();
    if (ui.view !== "workspace") return;
    ui.syncTimer = globalObj.setTimeout(async () => {
      if (ui.view !== "workspace") return;
      try {
        await chat.syncOnce({ timeoutMs: 15000 });
      } catch {
        // Retry calmly on transient network errors.
      }
      scheduleSync();
    }, 1500);
  }

  function showConnectScreen() {
    stopSyncLoop();
    ui.view = "connect";
    connectShell.hidden = false;
    appShell.hidden = true;
    appShell.innerHTML = "";
  }

  async function enterWorkspace() {
    ui.busy = true;
    ui.error = "";
    render();
    try {
      const terms = await chat.loadTermsStatus();
      if (terms && terms.accepted === false) {
        ui.view = "terms";
        ui.busy = false;
        render();
        return;
      }
      await chat.loadOrganizations();
      const snap = chat.snapshot();
      if (snap.orgs.length > 0 && !ui.selectedOrgId) {
        ui.selectedOrgId = snap.orgs[0].id;
      }
      await chat.loadBlocks().catch(() => {});
      await chat.connectChat();
      await chat.syncOnce({ timeoutMs: 0 });
      ui.devices = await chat.listDevices().catch(() => []);
      ui.view = "workspace";
      ui.busy = false;
      render();
      scheduleSync();
    } catch (err) {
      ui.busy = false;
      ui.error = err instanceof Error ? err.message : "Could not connect to chat.";
      ui.view = chat.snapshot().signedIn ? "workspace" : "login";
      render();
    }
  }

  async function handleServerSelected(serverUrl) {
    ui.error = "";
    ui.notice = "";
    await chat.setServerUrl(serverUrl, { allowLoopbackHttp: true });
    connectShell.hidden = true;
    appShell.hidden = false;
    const restored = await chat.restoreSavedSession(serverUrl);
    if (restored && chat.snapshot().signedIn) {
      await enterWorkspace();
    } else {
      ui.view = "login";
      render();
    }
  }

  async function switchServer() {
    stopSyncLoop();
    await chat.signOut({ clearServer: true });
    await clearSavedOrgServerUrl();
    showConnectScreen();
    const form = doc.getElementById("server-form");
    const savedCard = doc.getElementById("saved-server-card");
    if (savedCard) savedCard.hidden = true;
    if (form) form.hidden = false;
  }

  function renderBanner() {
    const nodes = [];
    if (ui.error) {
      nodes.push(el(doc, "p", { className: "error", role: "alert", textContent: ui.error }));
    }
    if (ui.notice) {
      nodes.push(el(doc, "p", { className: "notice", role: "status", textContent: ui.notice }));
    }
    return nodes;
  }

  function renderLoginView(snap) {
    const emailInput = el(doc, "input", {
      id: "login-email",
      type: "email",
      autocomplete: "username",
      autocapitalize: "none",
      required: true,
      placeholder: "name@organisation.example",
    });
    const passwordInput = el(doc, "input", {
      id: "login-password",
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const form = el(
      doc,
      "form",
      {
        className: "card-shell",
        onSubmit: async (ev) => {
          ev.preventDefault();
          ui.error = "";
          ui.busy = true;
          render();
          try {
            const res = await chat.login(emailInput.value, passwordInput.value);
            ui.busy = false;
            if (res.mfaRequired) {
              ui.view = "mfa";
              render();
              return;
            }
            await enterWorkspace();
          } catch (err) {
            ui.busy = false;
            ui.error = err instanceof Error ? err.message : "Sign-in failed.";
            render();
          }
        },
      },
      [
        el(doc, "h1", { textContent: "Sign in" }),
        el(doc, "p", {
          className: "muted-line",
          textContent: `Server: ${snap.serverUrl || ""}`,
        }),
        ...renderBanner(),
        el(doc, "div", { className: "field" }, [
          el(doc, "label", { for: "login-email", textContent: "Email" }),
          emailInput,
        ]),
        el(doc, "div", { className: "field" }, [
          el(doc, "label", { for: "login-password", textContent: "Password" }),
          passwordInput,
        ]),
        el(doc, "div", { className: "actions" }, [
          el(doc, "button", {
            type: "submit",
            className: "primary",
            disabled: ui.busy,
            textContent: ui.busy ? "Signing in…" : "Sign in",
          }),
          el(doc, "button", {
            type: "button",
            className: "secondary",
            onClick: () => void switchServer(),
            textContent: "Change server",
          }),
        ]),
      ],
    );
    return form;
  }

  function renderMfaView(snap) {
    const factors = snap.pendingMfa?.factors ?? [];
    const codeInput = el(doc, "input", {
      id: "mfa-code",
      type: "text",
      inputmode: "numeric",
      autocomplete: "one-time-code",
      maxlength: "6",
      placeholder: "123456",
      required: true,
    });
    const factorId = factors[0]?.id ?? "";
    return el(
      doc,
      "form",
      {
        className: "card-shell",
        onSubmit: async (ev) => {
          ev.preventDefault();
          ui.error = "";
          ui.busy = true;
          render();
          try {
            await chat.verifyMfa(factorId, codeInput.value);
            ui.busy = false;
            await enterWorkspace();
          } catch (err) {
            ui.busy = false;
            ui.error = err instanceof Error ? err.message : "Verification code was not accepted.";
            render();
          }
        },
      },
      [
        el(doc, "h1", { textContent: "Two-factor verification" }),
        el(doc, "p", {
          className: "muted-line",
          textContent: "Enter the 6-digit code from your authenticator app.",
        }),
        ...renderBanner(),
        el(doc, "div", { className: "field" }, [
          el(doc, "label", { for: "mfa-code", textContent: "Verification code" }),
          codeInput,
        ]),
        el(doc, "div", { className: "actions" }, [
          el(doc, "button", {
            type: "submit",
            className: "primary",
            disabled: ui.busy || !factorId,
            textContent: ui.busy ? "Verifying…" : "Verify",
          }),
          el(doc, "button", {
            type: "button",
            className: "secondary",
            onClick: () => {
              ui.view = "login";
              ui.error = "";
              render();
            },
            textContent: "Back",
          }),
        ]),
      ],
    );
  }

  function renderTermsView(snap) {
    const version = snap.terms?.currentVersion || snap.terms?.current_version || "1.0";
    return el(doc, "section", { className: "card-shell" }, [
      el(doc, "h1", { textContent: "Terms of Use" }),
      el(doc, "p", {
        textContent:
          "Review and accept your organisation's Terms of Use and Privacy Policy before joining encrypted chats.",
      }),
      ...renderBanner(),
      el(doc, "div", { className: "actions", style: "margin-bottom:14px" }, [
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => void openExternalUrl(`${snap.serverUrl}/terms`, globalObj),
          textContent: "Read Terms",
        }),
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => void openExternalUrl(`${snap.serverUrl}/privacy`, globalObj),
          textContent: "Privacy Policy",
        }),
      ]),
      el(doc, "div", { className: "actions" }, [
        el(doc, "button", {
          type: "button",
          className: "primary",
          disabled: ui.busy,
          onClick: async () => {
            ui.busy = true;
            ui.error = "";
            render();
            try {
              await chat.acceptTerms(version);
              await enterWorkspace();
            } catch (err) {
              ui.busy = false;
              ui.error = err instanceof Error ? err.message : "Could not record acceptance.";
              render();
            }
          },
          textContent: ui.busy ? "Saving…" : "Accept and continue",
        }),
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => void chat.signOut().then(() => {
            ui.view = "login";
            render();
          }),
          textContent: "Sign out",
        }),
      ]),
    ]);
  }

  function renderChatsTab(snap) {
    const items = [];
    if (snap.invites.length > 0) {
      items.push(el(doc, "h2", { className: "section-heading", textContent: "Invitations" }));
      for (const inv of snap.invites) {
        items.push(
          el(doc, "div", { className: "list-card" }, [
            el(doc, "div", { className: "row-title", textContent: inv.name || inv.roomId }),
            el(doc, "div", {
              className: "row-meta",
              textContent: inv.inviter
                ? `Invited by ${inv.inviter}`
                : "Encrypted chat invitation",
            }),
            el(doc, "div", { className: "actions", style: "margin-top:10px" }, [
              el(doc, "button", {
                type: "button",
                className: "primary",
                onClick: async () => {
                  try {
                    await chat.acceptInvite(inv.roomId);
                    ui.activeRoomId = inv.roomId;
                    render();
                  } catch (err) {
                    ui.error = err instanceof Error ? err.message : "Could not join room.";
                    render();
                  }
                },
                textContent: "Accept",
              }),
              el(doc, "button", {
                type: "button",
                className: "secondary",
                onClick: async () => {
                  try {
                    await chat.declineInvite(inv.roomId);
                    render();
                  } catch (err) {
                    ui.error = err instanceof Error ? err.message : "Could not decline invite.";
                    render();
                  }
                },
                textContent: "Decline",
              }),
            ]),
          ]),
        );
      }
    }

    items.push(
      el(doc, "div", { className: "section-header-row" }, [
        el(doc, "h2", { className: "section-heading", textContent: "Conversations" }),
        el(doc, "button", {
          type: "button",
          className: "text-btn",
          onClick: async () => {
            ui.error = "";
            try {
              await chat.syncOnce({ timeoutMs: 0 });
            } catch (err) {
              ui.error = err instanceof Error ? err.message : "Sync failed.";
              render();
            }
          },
          textContent: "Refresh",
        }),
      ]),
    );

    if (snap.rooms.length === 0) {
      items.push(
        el(doc, "div", { className: "empty-box" }, [
          el(doc, "p", { textContent: "No conversations yet." }),
          el(doc, "button", {
            type: "button",
            className: "primary",
            onClick: () => {
              ui.tab = "new";
              render();
            },
            textContent: "Start a new chat",
          }),
        ]),
      );
    } else {
      for (const room of snap.rooms) {
        const last = room.events[room.events.length - 1];
        const preview = !last
          ? "Encrypted room"
          : last.state.kind === "text"
            ? last.state.body
            : last.state.kind === "embed"
              ? `[Artifact] ${last.state.embed.title || last.state.embed.kind}`
              : last.state.kind === "agent-refused"
                ? "Refused agent event"
                : "Encrypted message";
        items.push(
          el(
            doc,
            "button",
            {
              type: "button",
              className: "room-row",
              onClick: () => {
                ui.activeRoomId = room.roomId;
                ui.error = "";
                render();
              },
            },
            [
              el(doc, "div", { className: "row-top" }, [
                el(doc, "span", { className: "row-title", textContent: room.name }),
                room.unreadCount > 0
                  ? el(doc, "span", {
                      className: "unread-count",
                      textContent: `${room.unreadCount} unread`,
                    })
                  : null,
              ]),
              el(doc, "div", { className: "row-meta", textContent: preview.slice(0, 120) }),
            ],
          ),
        );
      }
    }

    return el(doc, "section", { className: "panel-body" }, items);
  }

  function renderEmbedCard(embed) {
    return el(doc, "div", { className: "embed-card" }, [
      el(doc, "div", {
        className: "embed-meta",
        textContent: `Agent artifact (${embed.kind}) · ${embed.agent_attribution.principal}`,
      }),
      el(doc, "div", {
        className: "embed-title",
        textContent: embed.title || embed.url,
      }),
      el(doc, "div", {
        className: "embed-meta",
        textContent: `On behalf of ${embed.agent_attribution.on_behalf_of}`,
      }),
      el(doc, "button", {
        type: "button",
        className: "secondary",
        style: "margin-top:8px",
        onClick: () => void openExternalUrl(embed.url, globalObj),
        textContent: "Open artifact URL",
      }),
    ]);
  }

  function renderRoomView(snap, room) {
    const selfId = snap.matrix?.userId;
    const composerInput = el(doc, "input", {
      type: "text",
      placeholder: "Message…",
      "aria-label": "Message",
    });

    const timelineItems = [
      el(doc, "p", {
        className: "history-note",
        textContent:
          "Messages are end-to-end encrypted on this device. History sent before you joined is unavailable.",
      }),
    ];

    for (const change of snap.identityChanges) {
      if (room.members.includes(change.userId)) {
        timelineItems.push(
          el(doc, "div", { className: "error", role: "alert" }, [
            el(doc, "strong", { textContent: `${change.userId}: ` }),
            change.message,
          ]),
        );
      }
    }

    for (const ev of room.events) {
      const ownMsg = ev.sender === selfId;
      let bodyNode;
      if (ev.state.kind === "text") {
        bodyNode = el(doc, "div", { className: "msg-body", textContent: ev.state.body });
      } else if (ev.state.kind === "embed") {
        bodyNode = renderEmbedCard(ev.state.embed);
      } else if (ev.state.kind === "agent-refused") {
        bodyNode = el(doc, "div", {
          className: "msg-refused",
          textContent: `Refused agent event (${ev.state.reason})`,
        });
      } else {
        bodyNode = el(doc, "div", {
          className: "msg-refused",
          textContent: `Unable to decrypt message (${ev.state.reason || "unavailable"})`,
        });
      }

      const actions = ownMsg
        ? null
        : el(doc, "div", { className: "msg-actions" }, [
            el(doc, "button", {
              type: "button",
              className: "text-btn",
              onClick: () => {
                ui.reportTarget = { roomId: room.roomId, eventId: ev.eventId, sender: ev.sender };
                render();
              },
              textContent: "Report",
            }),
            el(doc, "button", {
              type: "button",
              className: "text-btn",
              onClick: async () => {
                try {
                  await chat.blockUser(ev.sender);
                  ui.notice = `Blocked ${ev.sender}.`;
                  render();
                } catch (err) {
                  ui.error = err instanceof Error ? err.message : "Could not block user.";
                  render();
                }
              },
              textContent: "Block",
            }),
          ]);

      timelineItems.push(
        el(doc, "article", { className: ownMsg ? "msg-bubble own" : "msg-bubble" }, [
          el(doc, "div", {
            className: "msg-meta",
            textContent: `${ownMsg ? "You" : ev.sender} · ${formatTime(ev.ts)}`,
          }),
          bodyNode,
          actions,
        ]),
      );
    }

    let reportPanel = null;
    if (ui.reportTarget && ui.reportTarget.roomId === room.roomId) {
      const detailsInput = el(doc, "input", {
        type: "text",
        placeholder: "Optional details for reviewers",
        "aria-label": "Report details",
      });
      reportPanel = el(doc, "div", { className: "list-card" }, [
        el(doc, "div", {
          className: "row-title",
          textContent: `Report message from ${ui.reportTarget.sender}`,
        }),
        detailsInput,
        el(doc, "div", { className: "actions", style: "margin-top:8px" }, [
          el(doc, "button", {
            type: "button",
            className: "primary",
            onClick: async () => {
              try {
                await chat.reportMessage({
                  roomId: ui.reportTarget.roomId,
                  eventId: ui.reportTarget.eventId,
                  reportedMatrixUserId: ui.reportTarget.sender,
                  reason: "abuse",
                  details: detailsInput.value,
                });
                ui.reportTarget = null;
                ui.notice = "Report submitted for human review.";
                render();
              } catch (err) {
                ui.error = err instanceof Error ? err.message : "Could not submit report.";
                render();
              }
            },
            textContent: "Submit report",
          }),
          el(doc, "button", {
            type: "button",
            className: "secondary",
            onClick: () => {
              ui.reportTarget = null;
              render();
            },
            textContent: "Cancel",
          }),
        ]),
      ]);
    }

    const composer = el(
      doc,
      "form",
      {
        className: "composer",
        onSubmit: async (ev) => {
          ev.preventDefault();
          const text = composerInput.value.trim();
          if (!text) return;
          ui.error = "";
          try {
            await chat.sendMessage(room.roomId, text);
            composerInput.value = "";
            render();
          } catch (err) {
            ui.error = err instanceof Error ? err.message : "Message could not be sent.";
            render();
          }
        },
      },
      [
        composerInput,
        el(doc, "button", { type: "submit", className: "primary", textContent: "Send" }),
      ],
    );

    return el(doc, "section", { className: "room-view" }, [
      el(doc, "header", { className: "top-bar" }, [
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => {
            ui.activeRoomId = null;
            ui.reportTarget = null;
            render();
          },
          textContent: "Back",
        }),
        el(doc, "div", { className: "top-bar-title" }, [
          el(doc, "div", { className: "row-title", textContent: room.name }),
          el(doc, "div", {
            className: "row-meta",
            textContent: `${room.members.length} members`,
          }),
        ]),
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: async () => {
            try {
              await chat.leaveRoom(room.roomId);
              ui.activeRoomId = null;
              render();
            } catch (err) {
              ui.error = err instanceof Error ? err.message : "Could not leave room.";
              render();
            }
          },
          textContent: "Leave",
        }),
      ]),
      ...renderBanner(),
      reportPanel,
      el(doc, "div", { className: "timeline" }, timelineItems),
      composer,
    ]);
  }

  function renderNewChatTab(snap) {
    const queryInput = el(doc, "input", {
      type: "search",
      value: ui.colleagueQuery,
      placeholder: "Search colleagues by name or email",
      "aria-label": "Search organisation colleagues",
    });
    const federatedInput = el(doc, "input", {
      type: "text",
      value: ui.federatedInput,
      placeholder: "@p…:other-server.example",
      "aria-label": "Federated chat address",
    });
    const groupNameInput = el(doc, "input", {
      type: "text",
      value: ui.groupName,
      placeholder: "Group name (optional)",
      "aria-label": "Group name",
    });

    const addPeer = (peer) => {
      if (ui.chatKind === "direct") {
        ui.selectedPeers = [peer];
      } else if (!ui.selectedPeers.some((p) => p.user_id === peer.user_id)) {
        ui.selectedPeers = [...ui.selectedPeers, peer];
      }
      render();
    };

    const orgSelector =
      snap.orgs.length > 0
        ? el(
            doc,
            "select",
            {
              "aria-label": "Organisation",
              onChange: (ev) => {
                ui.selectedOrgId = ev.target.value;
                ui.colleagues = [];
                render();
              },
            },
            snap.orgs.map((org) =>
              el(doc, "option", {
                value: org.id,
                selected: org.id === ui.selectedOrgId,
                textContent: org.name,
              }),
            ),
          )
        : null;

    return el(doc, "section", { className: "panel-body" }, [
      el(doc, "h2", { className: "section-heading", textContent: "Start a chat" }),
      el(doc, "div", { className: "actions", style: "margin-bottom:12px" }, [
        el(doc, "button", {
          type: "button",
          className: ui.chatKind === "direct" ? "primary" : "secondary",
          "aria-pressed": ui.chatKind === "direct" ? "true" : "false",
          onClick: () => {
            ui.chatKind = "direct";
            ui.selectedPeers = ui.selectedPeers.slice(0, 1);
            render();
          },
          textContent: "Direct message",
        }),
        el(doc, "button", {
          type: "button",
          className: ui.chatKind === "group" ? "primary" : "secondary",
          "aria-pressed": ui.chatKind === "group" ? "true" : "false",
          onClick: () => {
            ui.chatKind = "group";
            render();
          },
          textContent: "Group chat",
        }),
      ]),
      ui.chatKind === "group"
        ? el(doc, "div", { className: "field" }, [
            el(doc, "label", { textContent: "Group name" }),
            groupNameInput,
          ])
        : null,
      el(doc, "div", { className: "list-card" }, [
        el(doc, "div", { className: "row-title", textContent: "Find colleagues in your organisation" }),
        orgSelector,
        el(doc, "div", { className: "inline-row" }, [
          queryInput,
          el(doc, "button", {
            type: "button",
            className: "secondary",
            disabled: !ui.selectedOrgId,
            onClick: async () => {
              ui.colleagueQuery = queryInput.value;
              ui.error = "";
              try {
                ui.colleagues = await chat.searchColleagues(ui.selectedOrgId, ui.colleagueQuery);
                render();
              } catch (err) {
                ui.error = err instanceof Error ? err.message : "Could not search colleagues.";
                render();
              }
            },
            textContent: "Search",
          }),
        ]),
        ...ui.colleagues.map((c) =>
          el(doc, "div", { className: "inline-row" }, [
            el(doc, "div", {}, [
              el(doc, "div", { className: "row-title", textContent: c.display_name || c.user_id }),
              el(doc, "div", { className: "row-meta", textContent: c.user_id }),
            ]),
            el(doc, "button", {
              type: "button",
              className: "secondary",
              onClick: () => addPeer(c),
              textContent: "Add",
            }),
          ]),
        ),
      ]),
      el(doc, "div", { className: "list-card" }, [
        el(doc, "div", { className: "row-title", textContent: "Add federated person by exact chat address" }),
        el(doc, "div", { className: "inline-row" }, [
          federatedInput,
          el(doc, "button", {
            type: "button",
            className: "secondary",
            onClick: async () => {
              ui.federatedInput = federatedInput.value.trim();
              ui.error = "";
              try {
                if (!isMatrixUserId(ui.federatedInput)) {
                  throw new Error("Enter an exact chat address such as @p…:server.example.");
                }
                const found = await chat.lookupFederatedUser(ui.federatedInput);
                ui.federatedInput = "";
                addPeer(found);
              } catch (err) {
                ui.error = err instanceof Error ? err.message : "Person not found.";
                render();
              }
            },
            textContent: "Add",
          }),
        ]),
      ]),
      ui.selectedPeers.length > 0
        ? el(doc, "div", { className: "list-card" }, [
            el(doc, "div", { className: "row-title", textContent: "Selected" }),
            ...ui.selectedPeers.map((p) =>
              el(doc, "div", { className: "inline-row" }, [
                el(doc, "span", { textContent: p.display_name ? `${p.display_name} (${p.user_id})` : p.user_id }),
                el(doc, "button", {
                  type: "button",
                  className: "text-btn",
                  onClick: () => {
                    ui.selectedPeers = ui.selectedPeers.filter((x) => x.user_id !== p.user_id);
                    render();
                  },
                  textContent: "Remove",
                }),
              ]),
            ),
            el(doc, "button", {
              type: "button",
              className: "primary",
              style: "margin-top:10px;width:100%",
              onClick: async () => {
                ui.error = "";
                ui.groupName = groupNameInput.value;
                try {
                  const roomId = await chat.createRoom({
                    isDirect: ui.chatKind === "direct",
                    name: ui.chatKind === "group" ? ui.groupName : "",
                    members: ui.selectedPeers.map((p) => p.user_id),
                  });
                  ui.selectedPeers = [];
                  ui.groupName = "";
                  ui.tab = "chats";
                  ui.activeRoomId = roomId;
                  render();
                } catch (err) {
                  ui.error = err instanceof Error ? err.message : "Could not create chat.";
                  render();
                }
              },
              textContent: ui.chatKind === "direct" ? "Start direct message" : "Create encrypted group",
            }),
          ])
        : null,
    ]);
  }

  function renderAccountTab(snap) {
    const matrixId = snap.matrix?.userId || "Not connected";
    return el(doc, "section", { className: "panel-body" }, [
      el(doc, "h2", { className: "section-heading", textContent: "Account & chat address" }),
      el(doc, "div", { className: "list-card" }, [
        el(doc, "div", { className: "saved-label", textContent: "Signed in as" }),
        el(doc, "div", { className: "row-title", textContent: snap.user?.email || "" }),
        el(doc, "div", { className: "saved-label", style: "margin-top:10px", textContent: "Your chat address (share for federated DMs)" }),
        el(doc, "div", { className: "saved-url", textContent: matrixId }),
        snap.matrix?.userId
          ? el(doc, "button", {
              type: "button",
              className: "secondary",
              style: "margin-top:10px",
              onClick: async () => {
                try {
                  await globalObj.navigator?.clipboard?.writeText(snap.matrix.userId);
                  ui.notice = "Chat address copied.";
                  render();
                } catch {
                  ui.notice = snap.matrix.userId;
                  render();
                }
              },
              textContent: "Copy chat address",
            })
          : null,
      ]),
      el(doc, "div", { className: "list-card" }, [
        el(doc, "div", { className: "row-title", textContent: `Active chat devices (${ui.devices.length})` }),
        ...ui.devices.map((dev) =>
          el(doc, "div", {
            className: "row-meta",
            textContent: `${dev.display_name || dev.device_id} · ${dev.device_id}`,
          }),
        ),
      ]),
      snap.blocks.length > 0
        ? el(doc, "div", { className: "list-card" }, [
            el(doc, "div", { className: "row-title", textContent: "Blocked users" }),
            ...snap.blocks.map((block) =>
              el(doc, "div", { className: "inline-row" }, [
                el(doc, "span", { className: "row-meta", textContent: block.target }),
                el(doc, "button", {
                  type: "button",
                  className: "text-btn",
                  onClick: async () => {
                    await chat.unblockUser(block.id, block.target);
                    render();
                  },
                  textContent: "Unblock",
                }),
              ]),
            ),
          ])
        : null,
      el(doc, "div", { className: "actions" }, [
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => void openExternalUrl(`${snap.serverUrl}/assistant`, globalObj),
          textContent: "Open Web Workspace",
        }),
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => void openExternalUrl(`${snap.serverUrl}/support`, globalObj),
          textContent: "Support",
        }),
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: () => void switchServer(),
          textContent: "Change server",
        }),
        el(doc, "button", {
          type: "button",
          className: "secondary",
          onClick: async () => {
            stopSyncLoop();
            await chat.signOut({ clearServer: false });
            ui.view = "login";
            ui.activeRoomId = null;
            render();
          },
          textContent: "Sign out",
        }),
      ]),
    ]);
  }

  function renderWorkspace(snap) {
    if (ui.activeRoomId) {
      const room = snap.rooms.find((r) => r.roomId === ui.activeRoomId);
      if (room) return renderRoomView(snap, room);
      ui.activeRoomId = null;
    }

    const body =
      ui.tab === "new"
        ? renderNewChatTab(snap)
        : ui.tab === "account"
          ? renderAccountTab(snap)
          : renderChatsTab(snap);

    return el(doc, "div", { className: "workspace-shell" }, [
      el(doc, "header", { className: "top-bar" }, [
        el(doc, "div", { className: "top-bar-title" }, [
          el(doc, "h1", { style: "margin:0;font-size:18px", textContent: "Chat" }),
          el(doc, "div", { className: "row-meta", textContent: snap.serverUrl || "" }),
        ]),
      ]),
      ...renderBanner(),
      body,
      el(doc, "nav", { className: "bottom-nav", "aria-label": "Primary" }, [
        el(doc, "button", {
          type: "button",
          className: ui.tab === "chats" ? "nav-btn active" : "nav-btn",
          "aria-current": ui.tab === "chats" ? "page" : undefined,
          onClick: () => {
            ui.tab = "chats";
            render();
          },
          textContent: snap.invites.length > 0 ? `Chats (${snap.invites.length})` : "Chats",
        }),
        el(doc, "button", {
          type: "button",
          className: ui.tab === "new" ? "nav-btn active" : "nav-btn",
          "aria-current": ui.tab === "new" ? "page" : undefined,
          onClick: () => {
            ui.tab = "new";
            render();
          },
          textContent: "New chat",
        }),
        el(doc, "button", {
          type: "button",
          className: ui.tab === "account" ? "nav-btn active" : "nav-btn",
          "aria-current": ui.tab === "account" ? "page" : undefined,
          onClick: () => {
            ui.tab = "account";
            render();
          },
          textContent: "Account",
        }),
      ]),
    ]);
  }

  function render() {
    if (ui.view === "connect") return;
    const snap = chat.snapshot();
    appShell.innerHTML = "";
    if (ui.view === "login") appShell.appendChild(renderLoginView(snap));
    else if (ui.view === "mfa") appShell.appendChild(renderMfaView(snap));
    else if (ui.view === "terms") appShell.appendChild(renderTermsView(snap));
    else appShell.appendChild(renderWorkspace(snap));
  }

  chat.subscribe(() => {
    if (ui.view === "workspace") render();
  });

  globalObj.addEventListener?.("chat:server-selected", (event) => {
    const serverUrl = event?.detail?.serverUrl;
    if (typeof serverUrl === "string" && serverUrl) {
      void handleServerSelected(serverUrl);
    }
  });

  // Auto-resume if a saved org server + signed-in mobile session already exist.
  const savedServer = await readSavedOrgServerUrl({ allowLoopbackHttp: true });
  if (savedServer) {
    const hasSession = await chat.restoreSavedSession(savedServer);
    if (hasSession && chat.snapshot().signedIn) {
      connectShell.hidden = true;
      appShell.hidden = false;
      await enterWorkspace();
    }
  }

  return { client: chat, handleServerSelected, switchServer };
}
