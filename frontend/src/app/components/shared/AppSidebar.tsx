"use client";

import { brand } from "@/app/lib/brand";
import {
    useState,
    useEffect,
    useMemo,
    useCallback,
    useRef,
    type UIEvent,
} from "react";
import {
  PanelLeft,
  ChevronsUpDown,
  ChevronDown,
  Loader2,
  MessageSquare,
  Plus,
} from "lucide-react";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import { useChatSidebarContext } from "@/app/contexts/ChatSidebarContext";
import { useSidebar } from "@/app/contexts/SidebarContext";
import { useChatAvailability } from "@/app/hooks/useChatAvailability";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { MikeIcon } from "@/app/components/chat/mike-icon";
import { SidebarChatItem } from "@/app/components/shared/SidebarChatItem";
import { SidebarHumanThread } from "@/app/components/shared/SidebarHumanThread";
import { isInviteBlocked } from "@/app/lib/chat/safetyActions";
import {
    ChatSkeuoIcon,
    IdeSkeuoIcon,
    FolderSkeuoIcon,
    LibrarySkeuoIcon,
    TabularReviewSkeuoIcon,
    WorkflowSkeuoIcon,
    OrganizationSkeuoIcon,
    SettingsSkeuoIcon,
    SignOutSkeuoIcon,
} from "@/app/components/shared/AppSidebarSkeuoIcons";
import { HistorySkeuoIcon } from "@/app/components/shared/HistorySkeuoIcon";
import { ProjectSvgIcon } from "@/app/components/shared/FolderSvgIcon";
import { listProjectSummaries } from "@/app/lib/mikeApi";
import type { Project } from "@/app/components/shared/types";
import { cn } from "@/app/lib/utils";
import { WarningPopup } from "@/app/components/popups/WarningPopup";
import { useAssistantHistoryStatuses } from "@/app/hooks/useAssistantHistoryStatuses";
import {
    LIQUID_GLASS_FLOAT_CLASS,
    LIQUID_GLASS_SELECTED_CLASS,
    LIQUID_GLASS_HOVER_CLASS,
} from "@/app/components/ui/liquid-surface";

const NAV_ITEMS = [
    { href: "/assistant", label: "Assistant", icon: ChatSkeuoIcon },
    { href: "/ide", label: "IDE", icon: IdeSkeuoIcon },
    { href: "/projects", label: "Projects", icon: FolderSkeuoIcon },
    { href: "/library", label: "Library", icon: LibrarySkeuoIcon },
    {
        href: "/tabular-reviews",
        label: "Tabular Review",
        icon: TabularReviewSkeuoIcon,
    },
    { href: "/workflows", label: "Workflows", icon: WorkflowSkeuoIcon },
];

const RECENT_PROJECT_PAGE_SIZE = 10;
const RECENT_PROJECT_LIST_HEIGHT_CLASS = "h-44";
const recentProjectsCache = new Map<
    string,
    { projects: Project[]; hasMore: boolean }
>();

function isNearScrollEnd(element: HTMLDivElement) {
    return (
        element.scrollHeight - element.scrollTop - element.clientHeight <= 32
    );
}

interface AppSidebarProps {
    isOpen: boolean;
    onToggle: () => void;
}

/** Below this width (Tailwind's md) the sidebar opens over the page. */
const MOBILE_BREAKPOINT_PX = 768;
/** Matches the document panel's slide (ChatView: duration-500). */
const SLIDE_MS = 500;

export function AppSidebar({ isOpen, onToggle }: AppSidebarProps) {
    const { user, signOut } = useAuth();
    const { profile } = useUserProfile();
    const { chats, loadingMoreChats, loadMoreChats, setCurrentChatId } =
        useChatHistoryContext();
    const chatSidebar = useChatSidebarContext();
    const { enabled: chatEnabled } = useChatAvailability();
    const navItems = useMemo(
        () =>
            chatEnabled
                ? [...NAV_ITEMS, { href: "/chat", label: "Chat", icon: MessageSquare }]
                : NAV_ITEMS,
        [chatEnabled],
    );
    const [signOutWarningOpen, setSignOutWarningOpen] = useState(false);
    const router = useRouter();
    const pathname = usePathname();
    const routeChatId = useMemo(() => {
        if (pathname.startsWith("/assistant/chat/")) {
            return pathname.split("/").pop() ?? null;
        }

        const projectChatMatch = pathname.match(
            /^\/projects\/[^/]+\/assistant\/chat\/([^/]+)/,
        );
        return projectChatMatch?.[1] ?? null;
    }, [pathname]);
    const chatIds = useMemo(
        () => (chats ?? []).map((chat) => chat.id),
        [chats],
    );
    const {
        statuses: assistantHistoryStatuses,
        clearStatus: clearAssistantHistoryStatus,
    } = useAssistantHistoryStatuses({ activeChatId: routeChatId, chatIds });
    const humanRooms = useMemo(
        () => chatSidebar?.rooms ?? [],
        [chatSidebar?.rooms],
    );
    const threadItems = useMemo(() => {
        type Item =
            | { kind: "chat"; key: string; ts: number; chat: NonNullable<typeof chats>[number] }
            | { kind: "human"; key: string; ts: number; room: (typeof humanRooms)[number] };
        const items: Item[] = [];
        for (const chat of chats ?? []) {
            const ts = Date.parse(chat.updated_at || chat.created_at || "") || 0;
            items.push({ kind: "chat", key: `chat:${chat.id}`, ts, chat });
        }
        const blocked = chatSidebar?.blockedEntries ?? [];
        for (const room of humanRooms) {
            if (room.membership === "invite" && isInviteBlocked(room, [...blocked])) {
                continue;
            }
            const ts =
                room.membership === "invite"
                    ? Number.MAX_SAFE_INTEGER
                    : (room.lastActivityTs ?? 0);
            items.push({ kind: "human", key: `room:${room.roomId}`, ts, room });
        }
        return items.sort((a, b) => b.ts - a.ts);
    }, [chats, humanRooms, chatSidebar?.blockedEntries]);
    const [shouldAnimate, setShouldAnimate] = useState(false);
    const { setSidebarOpen } = useSidebar();
    // On a phone the open sidebar lies over the page and slides in and out
    // like the document panel. Once `isOpen` turns false the panel is already
    // travelling off-screen, so the open layout lingers until it has gone
    // rather than swapping to the collapsed rail mid-slide.
    const [closing, setClosing] = useState(false);
    const [wasOpen, setWasOpen] = useState(isOpen);
    if (wasOpen !== isOpen) {
        setWasOpen(isOpen);
        setClosing(
            wasOpen &&
                !isOpen &&
                typeof window !== "undefined" &&
                window.innerWidth < MOBILE_BREAKPOINT_PX &&
                !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
        );
    }
    useEffect(() => {
        if (!closing) return;
        const timer = window.setTimeout(() => setClosing(false), SLIDE_MS);
        return () => window.clearTimeout(timer);
    }, [closing]);
    const open = isOpen || closing;
    const dismissOnPhone = useCallback(() => {
        if (isOpen && window.innerWidth < MOBILE_BREAKPOINT_PX) {
            setSidebarOpen(false);
        }
    }, [isOpen, setSidebarOpen]);
    const go = useCallback(
        (href: string) => {
            router.push(href);
            dismissOnPhone();
        },
        [router, dismissOnPhone],
    );
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    const [projectsCollapsed, setProjectsCollapsed] = useState(false);
    const [historyCollapsed, setHistoryCollapsed] = useState(false);
    const userId = user?.id ?? null;
    const [recentProjects, setRecentProjects] = useState<Project[] | null>(
        null,
    );
    const [hasMoreRecentProjects, setHasMoreRecentProjects] = useState(false);
    const [loadingMoreRecentProjects, setLoadingMoreRecentProjects] =
        useState(false);
    const loadingMoreRecentProjectsRef = useRef(false);
    const displayedRecentProjects =
        recentProjects ??
        (userId ? recentProjectsCache.get(userId)?.projects : undefined) ??
        null;

    useEffect(() => {
        if (!userId) {
            setRecentProjects([]);
            setHasMoreRecentProjects(false);
            setLoadingMoreRecentProjects(false);
            loadingMoreRecentProjectsRef.current = false;
            return;
        }

        const cached = recentProjectsCache.get(userId);
        if (cached) {
            setRecentProjects(cached.projects);
            setHasMoreRecentProjects(cached.hasMore);
        } else {
            setRecentProjects(null);
            setHasMoreRecentProjects(false);
        }
        const controller = new AbortController();
        setLoadingMoreRecentProjects(false);
        loadingMoreRecentProjectsRef.current = false;

        listProjectSummaries({
            limit: RECENT_PROJECT_PAGE_SIZE + 1,
            signal: controller.signal,
        })
            .then((projects) => {
                if (controller.signal.aborted) return;
                const next = projects.slice(0, RECENT_PROJECT_PAGE_SIZE);
                const hasMore = projects.length > RECENT_PROJECT_PAGE_SIZE;
                recentProjectsCache.set(userId, { projects: next, hasMore });
                setRecentProjects(next);
                setHasMoreRecentProjects(hasMore);
            })
            .catch(() => {
                if (controller.signal.aborted) return;
                setRecentProjects([]);
                setHasMoreRecentProjects(false);
            });

        return () => controller.abort();
    }, [userId]);

    const loadMoreRecentProjects = useCallback(async () => {
        if (
            !userId ||
            recentProjects === null ||
            !hasMoreRecentProjects ||
            loadingMoreRecentProjectsRef.current
        ) {
            return;
        }

        loadingMoreRecentProjectsRef.current = true;
        setLoadingMoreRecentProjects(true);
        try {
            const projects = await listProjectSummaries({
                limit: RECENT_PROJECT_PAGE_SIZE + 1,
                offset: recentProjects.length,
            });
            const page = projects.slice(0, RECENT_PROJECT_PAGE_SIZE);
            setRecentProjects((current) => {
                const existing = new Set(
                    (current ?? []).map((project) => project.id),
                );
                const next = [
                    ...(current ?? []),
                    ...page.filter((project) => !existing.has(project.id)),
                ];
                recentProjectsCache.set(userId, {
                    projects: next,
                    hasMore: projects.length > RECENT_PROJECT_PAGE_SIZE,
                });
                return next;
            });
            setHasMoreRecentProjects(
                projects.length > RECENT_PROJECT_PAGE_SIZE,
            );
        } catch {
            // Keep the current page and allow the next scroll to retry.
        } finally {
            loadingMoreRecentProjectsRef.current = false;
            setLoadingMoreRecentProjects(false);
        }
    }, [hasMoreRecentProjects, recentProjects, userId]);

    const handleRecentProjectsScroll = useCallback(
        (event: UIEvent<HTMLDivElement>) => {
            if (isNearScrollEnd(event.currentTarget)) {
                void loadMoreRecentProjects();
            }
        },
        [loadMoreRecentProjects],
    );

    const handleChatHistoryScroll = useCallback(
        (event: UIEvent<HTMLDivElement>) => {
            if (isNearScrollEnd(event.currentTarget)) {
                void loadMoreChats();
            }
        },
        [loadMoreChats],
    );

    const handleToggle = () => {
        if (isOpen) setShouldAnimate(true);
        onToggle();
    };

    useEffect(() => {
        const handleClickOutside = () => setIsDropdownOpen(false);
        if (isDropdownOpen) {
            document.addEventListener("click", handleClickOutside);
            return () =>
                document.removeEventListener("click", handleClickOutside);
        }
    }, [isDropdownOpen]);

    useEffect(() => {
        setCurrentChatId(routeChatId);
    }, [routeChatId, setCurrentChatId]);

    const getUserInitials = (email: string) => {
        if (profile?.displayName)
            return profile.displayName.charAt(0).toUpperCase();
        return email.charAt(0).toUpperCase();
    };

    const getDisplayName = () => {
        if (!profile) return "";
        return profile.displayName || user?.email?.split("@")[0] || "";
    };

    const getUserTier = () => {
        if (!profile) return "";
        return profile.tier || "Free";
    };

    if (!user) return null;

    return (
        <>
            {/* Mobile: tapping outside the expanded sidebar closes it. The
                sidebar (z-[99]) sits above this scrim (z-[98]); md+ is
                unaffected since the sidebar is part of the layout there. */}
            <div
                className={cn(
                    "fixed inset-0 z-[98] bg-gray-300/20 transition-opacity duration-500 motion-reduce:transition-none md:hidden",
                    !isOpen && "pointer-events-none opacity-0",
                )}
                onClick={handleToggle}
                aria-hidden="true"
                data-testid="sidebar-scrim"
            />
            {/* On a phone the sidebar always has its open size and slides in
                from the left with the document panel's motion; closed, it is
                off-screen and `invisible`, so out of the tab order and the
                accessibility tree once the slide ends. md+ keeps the rail. */}
            <div
                className={cn(
                    open
                        ? "w-64 h-[calc(100dvh-1rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] md:h-[calc(100dvh-1.5rem)]"
                        : "w-[46px] md:h-[calc(100dvh-1.5rem)] max-md:w-64 max-md:h-[calc(100dvh-1rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))]",
                    !isOpen &&
                        "max-md:pointer-events-none max-md:invisible max-md:-translate-x-[calc(100%+1rem)]",
                    "my-2 ml-2 mr-0 md:my-3 md:ml-3 md:mr-0 rounded-2xl backdrop-blur-2xl overflow-visible",
                    LIQUID_GLASS_FLOAT_CLASS,
                    "absolute z-[99] flex shrink-0 flex-col transition-all duration-300 max-md:duration-500 max-md:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none max-md:fixed max-md:top-[env(safe-area-inset-top,0px)] md:relative",
                )}
                data-open={isOpen || undefined}
            >
                {/* Room for the Mac app's inset traffic lights, and a
                    handle to drag its window by: desktop/src/main.js sets
                    --mike-titlebar-inset; in a browser it is unset and this
                    strip has no height. */}
                <div
                    aria-hidden="true"
                    data-testid="titlebar-inset"
                    className="shrink-0 [-webkit-app-region:drag]"
                    style={{ height: "var(--mike-titlebar-inset, 0px)" }}
                />
                {/* Toggle + Logo. The product's name is a per-install
                    setting: a long one wraps and the row grows with it. */}
                <div
                    className={`min-h-11 shrink-0 items-center justify-between gap-1 px-1.5 ${
                        !open ? "hidden md:flex" : "flex"
                    }`}
                >
                    {open && (
                        <div className="min-w-0 px-1.5 py-1">
                            <Link
                                href="/assistant"
                                onClick={dismissOnPhone}
                                className="flex min-w-0 items-center gap-1.5 hover:opacity-80 transition-opacity"
                            >
                                <span className="flex shrink-0">
                                    <MikeIcon size={20} />
                                </span>
                                <span
                                    className={`min-w-0 break-words text-[22px] leading-tight font-light font-serif ${
                                        shouldAnimate ? "sidebar-fade-in" : ""
                                    }`}
                                >
                                    {brand.name}
                                </span>
                            </Link>
                        </div>
                    )}
                    <button
                        type="button"
                        onClick={handleToggle}
                        aria-label={open ? "Close sidebar" : "Open sidebar"}
                        className={cn(
                            "flex h-8 w-8 shrink-0 items-center p-2 transition-colors",
                            "rounded-md",
                            LIQUID_GLASS_HOVER_CLASS,
                        )}
                        title={open ? "Close sidebar" : "Open sidebar"}
                    >
                        <PanelLeft className="h-4 w-4 shrink-0" />
                    </button>
                </div>

                {/* Nav items */}
                <div className="pt-1.5">
                    {navItems.map(({ href, label, icon: Icon }) => {
                        const isActive =
                            href === "/assistant"
                                ? pathname === href
                                : href === "/projects"
                                  ? pathname === href
                                  : pathname === href ||
                                    pathname.startsWith(href + "/");
                        return (
                            <div key={href} className="px-1.5 py-0.5">
                                <button
                                    onClick={() => go(href)}
                                    title={!open ? label : ""}
                                    className={cn(
                                        "w-full h-8 flex items-center gap-3 px-2 py-2 rounded-md transition-colors text-left",
                                        isActive
                                            ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                                            : `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS}`,
                                        !open ? "hidden md:flex" : "flex",
                                    )}
                                >
                                    <Icon
                                        className={`h-4 w-4 flex-shrink-0 ${
                                            isActive
                                                ? "text-gray-900"
                                                : "text-black"
                                        }`}
                                    />
                                    {open && (
                                        <span
                                            className={`text-sm font-medium ${
                                                shouldAnimate
                                                    ? "sidebar-fade-in-2"
                                                    : ""
                                            }`}
                                        >
                                            {label}
                                        </span>
                                    )}
                                </button>
                            </div>
                        );
                    })}
                </div>

                {open && (
                    <div className="mt-4 flex min-h-0 flex-1 flex-col gap-4">
                        {/* Recent Projects */}
                        <div>
                            <button
                                onClick={() => setProjectsCollapsed((v) => !v)}
                                className={`mb-2 flex w-full items-center justify-between px-3.5 text-xs font-semibold text-gray-500 transition-colors hover:text-gray-700 ${
                                    shouldAnimate ? "sidebar-fade-in" : ""
                                }`}
                            >
                                <span>Recent Projects</span>
                                <ChevronDown
                                    className={`h-3.5 w-3.5 transition-transform ${
                                        projectsCollapsed ? "-rotate-90" : ""
                                    }`}
                                />
                            </button>
                            {!projectsCollapsed && (
                                <div
                                    className={cn(
                                        RECENT_PROJECT_LIST_HEIGHT_CLASS,
                                        "overflow-y-auto",
                                    )}
                                    onScroll={handleRecentProjectsScroll}
                                >
                                    {!displayedRecentProjects ? (
                                        <div className="space-y-1 px-1.5">
                                            {[50, 65, 45].map((w, i) => (
                                                <div
                                                    key={i}
                                                    className="flex h-8 items-center rounded-md px-3"
                                                >
                                                    <div
                                                        className="h-3 bg-gray-200 rounded animate-pulse"
                                                        style={{
                                                            width: `${w}%`,
                                                        }}
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                    ) : displayedRecentProjects.length === 0 ? (
                                        <div
                                            className={`px-4.5 py-2 text-xs text-gray-500 ${
                                                shouldAnimate
                                                    ? "sidebar-fade-in-2"
                                                    : ""
                                            }`}
                                        >
                                            No projects yet
                                        </div>
                                    ) : (
                                        <div
                                            className={`space-y-1 px-1.5 pb-1 ${
                                                shouldAnimate
                                                    ? "sidebar-fade-in-2"
                                                    : ""
                                            }`}
                                        >
                                            {displayedRecentProjects.map(
                                                (project) => {
                                                    const isActive =
                                                        pathname ===
                                                            `/projects/${project.id}` ||
                                                        pathname.startsWith(
                                                            `/projects/${project.id}/`,
                                                        );
                                                    return (
                                                        <button
                                                            key={project.id}
                                                            onClick={() =>
                                                                go(
                                                                    `/projects/${project.id}`,
                                                                )
                                                            }
                                                            title={project.name}
                                                            className={cn(
                                                                "flex h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors",
                                                                isActive
                                                                    ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                                                                    : `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS}`,
                                                            )}
                                                        >
                                                            <ProjectSvgIcon
                                                                open={isActive}
                                                                className="h-3.5 w-3.5 shrink-0"
                                                            />
                                                            <span className="min-w-0 flex-1 truncate">
                                                                {project.name}
                                                            </span>
                                                        </button>
                                                    );
                                                },
                                            )}
                                            {loadingMoreRecentProjects && (
                                                <div className="flex h-8 items-center justify-center">
                                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Threads: agent threads and human chat rooms/invites share one list */}
                        <div
                            className={cn(
                                "flex min-h-0 flex-col",
                                !historyCollapsed && "flex-1",
                            )}
                        >
                            <div className="mb-2 flex items-center justify-between gap-2 px-3.5">
                                <button
                                    onClick={() => setHistoryCollapsed((v) => !v)}
                                    className={`flex min-w-0 items-center gap-1.5 text-xs font-semibold text-gray-500 transition-colors hover:text-gray-700 ${
                                        shouldAnimate ? "sidebar-fade-in" : ""
                                    }`}
                                >
                                    <span>Threads</span>
                                    <ChevronDown
                                        className={`h-3.5 w-3.5 transition-transform ${
                                            historyCollapsed ? "-rotate-90" : ""
                                        }`}
                                    />
                                </button>
                                {chatSidebar && (chatSidebar.onNewChat || chatSidebar.onSelectRoom) && (
                                    <button
                                        type="button"
                                        aria-label="New chat thread"
                                        title="New chat"
                                        onClick={() => {
                                            if (chatSidebar.onNewChat) {
                                                chatSidebar.onNewChat();
                                            } else {
                                                chatSidebar.onSelectRoom?.(null);
                                            }
                                            dismissOnPhone();
                                        }}
                                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-900/5 hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                    >
                                        <Plus aria-hidden="true" className="h-3.5 w-3.5" />
                                    </button>
                                )}
                            </div>
                            <div
                                className={cn(
                                    "min-h-0 flex-1 overflow-y-auto",
                                    historyCollapsed && "hidden",
                                )}
                                onScroll={handleChatHistoryScroll}
                            >
                                {!chats && !chatSidebar ? (
                                    <div className="space-y-1.5 px-1.5">
                                        {[40, 60, 50, 70, 45].map((w, i) => (
                                            <div
                                                key={i}
                                                className="flex h-8 items-center rounded-md px-2.5"
                                            >
                                                <div className="mr-2 h-3.5 w-3.5 shrink-0 rounded bg-gray-200 animate-pulse" />
                                                <div
                                                    className="h-3 bg-gray-200 rounded animate-pulse"
                                                    style={{ width: `${w}%` }}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                ) : (chatSidebar?.loading && humanRooms.length === 0 && threadItems.length === 0) ? (
                                    <div className="space-y-1.5 px-1.5">
                                        {[40, 60, 50].map((w, i) => (
                                            <div
                                                key={i}
                                                className="flex h-8 items-center rounded-md px-2.5"
                                            >
                                                <div className="mr-2 h-3.5 w-3.5 shrink-0 rounded bg-gray-200 animate-pulse" />
                                                <div
                                                    className="h-3 bg-gray-200 rounded animate-pulse"
                                                    style={{ width: `${w}%` }}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                ) : threadItems.length === 0 ? (
                                    <div
                                        className={`text-xs text-gray-500 py-2 px-3.5 ${
                                            shouldAnimate
                                                ? "sidebar-fade-in-2"
                                                : ""
                                        }`}
                                    >
                                        No chats yet
                                    </div>
                                ) : (
                                    <>
                                        <div
                                            className={`space-y-1.5 px-1.5 ${
                                                shouldAnimate
                                                    ? "sidebar-fade-in-2"
                                                    : ""
                                            }`}
                                        >
                                            {threadItems.map((item) => {
                                                if (item.kind === "human") {
                                                    const room = item.room;
                                                    const busy =
                                                        chatSidebar?.inviteBusy?.[
                                                            room.roomId
                                                        ] ?? null;
                                                    const error =
                                                        chatSidebar?.inviteErrors?.[
                                                            room.roomId
                                                        ] ?? null;
                                                    return (
                                                        <SidebarHumanThread
                                                            key={item.key}
                                                            room={room}
                                                            members={
                                                                chatSidebar?.membersByRoom(
                                                                    room.roomId,
                                                                ) ?? []
                                                            }
                                                            isActive={
                                                                chatSidebar?.selectedRoomId ===
                                                                room.roomId
                                                            }
                                                            busyAction={busy}
                                                            error={error}
                                                            isMuted={chatSidebar?.mutedRoomIds.has(
                                                                room.roomId,
                                                            )}
                                                            onSelect={() => {
                                                                chatSidebar?.onSelectRoom?.(
                                                                    room.roomId,
                                                                );
                                                                dismissOnPhone();
                                                            }}
                                                            onAccept={
                                                                chatSidebar?.onAcceptInvite
                                                                    ? () =>
                                                                          chatSidebar.onAcceptInvite?.(
                                                                              room.roomId,
                                                                          )
                                                                    : undefined
                                                            }
                                                            onDecline={
                                                                chatSidebar?.onDeclineInvite
                                                                    ? () =>
                                                                          chatSidebar.onDeclineInvite?.(
                                                                              room.roomId,
                                                                          )
                                                                    : undefined
                                                            }
                                                        />
                                                    );
                                                }
                                                const chat = item.chat;
                                                return (
                                                    <SidebarChatItem
                                                        key={item.key}
                                                        chat={chat}
                                                        isActive={
                                                            routeChatId === chat.id
                                                        }
                                                        projectName={
                                                            chat.project_name ??
                                                            undefined
                                                        }
                                                        responseStatus={
                                                            assistantHistoryStatuses[
                                                                chat.id
                                                            ]
                                                        }
                                                        onSelect={() => {
                                                            clearAssistantHistoryStatus(
                                                                chat.id,
                                                            );
                                                            setCurrentChatId(
                                                                chat.id,
                                                            );
                                                            go(
                                                                chat.project_id
                                                                    ? `/projects/${chat.project_id}/assistant/chat/${chat.id}`
                                                                    : `/assistant/chat/${chat.id}`,
                                                            );
                                                        }}
                                                    />
                                                );
                                            })}
                                        </div>
                                        {loadingMoreChats && (
                                            <div className="flex h-8 items-center justify-center">
                                                <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                    </div>
                )}

                {/* User Profile */}
                <div className="mt-auto p-1">
                    {user && (
                        <div className="relative">
                            <button
                                type="button"
                                aria-expanded={isDropdownOpen}
                                aria-controls="account-dropdown"
                                aria-label="Account menu"
                                onClick={() =>
                                    setIsDropdownOpen(!isDropdownOpen)
                                }
                                className={cn(
                                    "flex h-12 w-full shrink-0 items-center rounded-xl px-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
                                    !open ? "hidden md:flex" : "",
                                    pathname.startsWith("/settings") ||
                                        pathname === "/history" ||
                                        isDropdownOpen
                                        ? LIQUID_GLASS_SELECTED_CLASS
                                        : LIQUID_GLASS_HOVER_CLASS,
                                )}
                                title={!open ? user.email : undefined}
                            >
                                <div className="h-6 w-6 flex-shrink-0 rounded-full bg-gray-700 flex items-center justify-center text-white text-sm font-medium font-serif">
                                    {getUserInitials(user.email)}
                                </div>
                                {open && (
                                    <div
                                        className={`text-left flex-1 min-w-0 pl-3 flex items-center justify-between gap-2 ${
                                            shouldAnimate
                                                ? "sidebar-fade-in-2"
                                                : ""
                                        }`}
                                    >
                                        <div className="flex flex-col gap-0.5 min-w-0">
                                            <div className="text-xs font-medium text-gray-900 leading-none">
                                                {getDisplayName()}
                                            </div>
                                            <div className="text-[11px] text-gray-500 leading-none">
                                                {getUserTier()}
                                            </div>
                                        </div>
                                        <ChevronsUpDown className="h-4 w-4 flex-shrink-0 text-gray-400" />
                                    </div>
                                )}
                            </button>

                            {isDropdownOpen && (
                                <div
                                    id="account-dropdown"
                                    className={cn(
                                        "absolute bottom-full left-0 z-50 mb-1 p-1 whitespace-nowrap",
                                        open ? "right-0" : "w-56",
                                        `${LIQUID_GLASS_FLOAT_CLASS} rounded-xl backdrop-blur-xl`,
                                    )}
                                >
                                    <button
                                        type="button"
                                        onClick={() => {
                                            go("/history");
                                            setIsDropdownOpen(false);
                                        }}
                                        className={cn(
                                            "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm text-gray-700",
                                            LIQUID_GLASS_HOVER_CLASS,
                                            pathname === "/history" &&
                                                LIQUID_GLASS_SELECTED_CLASS,
                                        )}
                                    >
                                        <HistorySkeuoIcon className="h-4 w-4" />
                                        History
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            go("/settings");
                                            setIsDropdownOpen(false);
                                        }}
                                        className={cn(
                                            "w-full px-2 py-2 text-left text-sm text-gray-700 flex items-center gap-2 rounded-md",
                                            LIQUID_GLASS_HOVER_CLASS,
                                        )}
                                    >
                                        <SettingsSkeuoIcon className="h-4 w-4" />
                                        Settings
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            go("/organizations");
                                            setIsDropdownOpen(false);
                                        }}
                                        className={cn(
                                            "w-full px-2 py-2 text-left text-sm text-gray-700 flex items-center gap-2 rounded-md",
                                            LIQUID_GLASS_HOVER_CLASS,
                                        )}
                                    >
                                        <OrganizationSkeuoIcon className="h-4 w-4" />
                                        Organizations
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setIsDropdownOpen(false);
                                            void signOut()
                                                .then(() => router.push("/"))
                                                .catch(() =>
                                                    setSignOutWarningOpen(true),
                                                );
                                        }}
                                        className={cn(
                                            "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm text-gray-700",
                                            LIQUID_GLASS_HOVER_CLASS,
                                        )}
                                    >
                                        <SignOutSkeuoIcon className="h-4 w-4" />
                                        Sign out
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>
            <WarningPopup
                open={signOutWarningOpen}
                title="Sign out failed"
                message="Unable to sign out. Please try again."
                onClose={() => setSignOutWarningOpen(false)}
            />
        </>
    );
}
