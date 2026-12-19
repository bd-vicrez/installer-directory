"use client";

import { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import AccessibleDialog from "./AccessibleDialog";

const NAV_ITEMS = [
  {
    label: "Staff action queue",
    href: "/admin/actions",
    icon: "M4 4h16v16H4z",
  },
  { label: "Owner access", href: "/admin/owners", icon: "M4 4h16v16H4z" },
  {
    label: "Traffic & inquiry outcomes",
    href: "/admin/performance",
    icon: "M4 4h16v16H4z",
  },
  {
    label: "Shop activation pilot",
    href: "/admin/pilot",
    icon: "M4 4h16v16H4z",
  },
  {
    label: "Staff sign-in security",
    href: "/admin/security",
    icon: "M4 4h16v16H4z",
  },
  {
    label: "Operations & measurement",
    href: "/admin/operations",
    icon: "M4 4h16v16H4z",
  },
  {
    label: "Ownership & corrections",
    href: "/admin/claims",
    icon: "M4 4h16v16H4z",
  },
  {
    label: "Data review pilot",
    href: "/admin/data-review",
    icon: "M4 4h16v16H4z",
  },
  {
    label: "Inquiries",
    href: "/admin/inquiries",
    icon: "M4 4h16v16H4zM4 6l8 6 8-6",
  },
  {
    label: "Contact permissions",
    href: "/admin/contacts",
    icon: "M4 4h16v16H4zM8 8h8M8 12h8M8 16h4",
  },
  {
    label: "Dashboard",
    href: "/admin",
    icon: "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-4 0a1 1 0 01-1-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 01-1 1",
  },
  {
    label: "Installers",
    href: "/admin/installers",
    icon: "M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4",
  },
  {
    label: "Applications",
    href: "/admin/applications",
    icon: "M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z",
  },
  {
    label: "Analytics",
    href: "/admin/analytics",
    icon: "M7 12l3-3 3 3 4-4M8 21l4-4 4 4M3 4h18M4 4h16v12a1 1 0 01-1 1H5a1 1 0 01-1-1V4z",
  },
];

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [staffName, setStaffName] = useState("Admin");
  const [correctionCount, setCorrectionCount] = useState<number | null>(null);
  const router = useRouter();
  const pathname = usePathname();

  // Skip auth check on login page
  const isLoginPage = pathname === "/admin/login";

  useEffect(() => {
    if (isLoginPage) {
      setAuthenticated(false);
      return;
    }
    fetch("/api/admin/auth")
      .then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          setStaffName(data.identity?.username || "Admin");
          setAuthenticated(true);
        } else {
          router.push("/admin/login");
        }
      })
      .catch(() => router.push("/admin/login"));
  }, [isLoginPage, router]);

  useEffect(() => {
    if (!authenticated || isLoginPage || pathname === "/admin/claims") return;
    const abort = new AbortController();
    fetch("/api/admin/listing-corrections?count=1", {
      cache: "no-store",
      signal: abort.signal,
    })
      .then(async (r) => (r.ok ? (await r.json()).pending : null))
      .then((count) => {
        if (!abort.signal.aborted)
          setCorrectionCount(Number.isInteger(count) ? count : null);
      })
      .catch(() => {
        if (!abort.signal.aborted) setCorrectionCount(null);
      });
    return () => abort.abort();
  }, [authenticated, isLoginPage, pathname]);

  function navLabel(item: (typeof NAV_ITEMS)[number]) {
    return item.href === "/admin/claims" &&
      pathname !== item.href &&
      correctionCount
      ? item.label + " (" + correctionCount + " corrections pending)"
      : item.label;
  }

  async function handleLogout() {
    await fetch("/api/admin/auth", { method: "DELETE" });
    router.push("/admin/login");
  }

  // Login page renders without shell
  if (isLoginPage) {
    return <>{children}</>;
  }

  // Loading state
  if (authenticated !== true) {
    return (
      <div className="min-h-screen bg-gray-950 flex items-center justify-center">
        <svg
          className="animate-spin h-10 w-10 text-vicrez-red"
          viewBox="0 0 24 24"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
            fill="none"
          />
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
          />
        </svg>
      </div>
    );
  }

  return (
    <div
      className={
        "min-h-screen flex " +
        (pathname === "/admin/inquiries" ? "inquiry-shell" : "bg-gray-950")
      }
    >
      <AccessibleDialog
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        title="Admin navigation"
      >
        <nav className="flex flex-col gap-2">
          {NAV_ITEMS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="p-3 border rounded-lg"
              onClick={() => setSidebarOpen(false)}
            >
              {navLabel(item)}
            </Link>
          ))}
        </nav>
      </AccessibleDialog>
      {/* Mobile sidebar overlay */}

      {/* Sidebar */}
      <aside
        className={`hidden lg:flex fixed lg:sticky top-0 left-0 z-50 h-screen w-64 bg-gray-900 border-r border-gray-800 flex flex-col transition-transform duration-200 lg:translate-x-0 ${sidebarOpen ? "translate-x-0" : "-translate-x-full"}`}
      >
        <div className="p-5 border-b border-gray-800">
          <Link href="/admin" className="flex items-center gap-2">
            <div
              className="w-8 h-8 bg-vicrez-red rounded-lg flex items-center justify-center"
              style={{ color: "#fff" }}
            >
              <span className="font-bold text-sm">V</span>
            </div>
            <span className="font-bold text-lg" style={{ color: "#ffffff" }}>
              Vicrez Admin
            </span>
          </Link>
        </div>

        <nav className="flex-1 p-4 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map((item) => {
            const isActive = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setSidebarOpen(false)}
                className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                  isActive
                    ? "bg-vicrez-red/10 text-vicrez-red"
                    : "text-gray-400 hover:text-gray-200 hover:bg-gray-800"
                }`}
                style={isActive ? { color: "#e31937" } : {}}
              >
                <svg
                  className="w-5 h-5 flex-shrink-0"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d={item.icon}
                  />
                </svg>
                <span style={isActive ? {} : { color: "inherit" }}>
                  {navLabel(item)}
                </span>
              </Link>
            );
          })}
        </nav>

        <div className="p-4 border-t border-gray-800">
          <Link
            href="/"
            className="flex items-center gap-2 px-3 py-2 text-sm text-gray-500 hover:text-gray-300 transition-colors"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M10 19l-7-7m0 0l7-7m-7 7h18"
              />
            </svg>
            <span style={{ color: "inherit" }}>Back to Site</span>
          </Link>
        </div>
      </aside>

      {/* Main content */}
      <div className="min-w-0 flex-1 flex flex-col min-h-screen">
        {/* Top header */}
        <header className="sticky top-0 z-30 bg-gray-900/80 backdrop-blur-md border-b border-gray-800">
          <div className="flex items-center justify-between px-4 lg:px-6 h-14">
            <button
              onClick={() => setSidebarOpen(true)}
              aria-label="Open admin navigation"
              className="lg:hidden p-1.5 rounded-lg hover:bg-gray-800 transition-colors"
            >
              <svg
                className="w-6 h-6 text-gray-400"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M4 6h16M4 12h16M4 18h16"
                />
              </svg>
            </button>

            <div className="flex items-center gap-4 ml-auto">
              <span className="text-sm text-gray-500 hidden sm:block">
                Logged in as{" "}
                <strong style={{ color: "#d1d5db" }}>{staffName}</strong>
              </span>
              <button
                onClick={handleLogout}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-red-400 hover:bg-gray-800 transition-colors"
                style={{ color: "#9ca3af" }}
              >
                <svg
                  className="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"
                  />
                </svg>
                Logout
              </button>
            </div>
          </div>
        </header>

        {/* Page content */}
        <main className="min-w-0 flex-1 p-4 lg:p-6">{children}</main>
      </div>
    </div>
  );
}
