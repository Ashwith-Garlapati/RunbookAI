"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { AuthShell, useAuthTheme } from "@/components/AuthShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COMPANY_SIZES = [
  "1-10 employees",
  "11-50 employees",
  "51-200 employees",
  "201-500 employees",
  "501-1000 employees",
  "1000+ employees",
];

function makeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
}

export default function OrganizationDetailsPage() {
  const router = useRouter();
  const { mounted, theme, toggleTheme } = useAuthTheme();

  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [workspaceName, setWorkspaceName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [website, setWebsite] = useState("");
  const [industry, setIndustry] = useState("");
  const [companySize, setCompanySize] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const loadSession = async () => {
      try {
        const supabase = getSupabaseBrowserClient();
        const {
          data: { session },
          error: sessionError,
        } = await supabase.auth.getSession();

        if (cancelled) return;

        if (sessionError || !session?.access_token) {
          router.replace("/");
          return;
        }

        setAccessToken(session.access_token);
      } catch (loadError) {
        console.error("Organization onboarding session check failed:", loadError);
        if (!cancelled) router.replace("/");
      } finally {
        if (!cancelled) setCheckingSession(false);
      }
    };

    void loadSession();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const handleWorkspaceNameChange = (value: string) => {
    setWorkspaceName(value);
    if (!slugEdited) setSlug(makeSlug(value));
    if (error) setError("");
  };

  const handleSlugChange = (value: string) => {
    setSlugEdited(true);
    setSlug(value.toLowerCase().replace(/\s+/g, "-"));
    if (error) setError("");
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");

    const normalizedName = workspaceName.trim();
    const normalizedSlug = slug.trim().toLowerCase();
    const normalizedWebsite = website.trim();
    const normalizedIndustry = industry.trim();

    if (normalizedName.length < 2 || normalizedName.length > 100) {
      setError("Workspace name must be between 2 and 100 characters.");
      return;
    }

    if (
      normalizedSlug.length === 0 ||
      normalizedSlug.length > 63 ||
      !SLUG_PATTERN.test(normalizedSlug)
    ) {
      setError("Use 1–63 lowercase letters or numbers, separated by single hyphens.");
      return;
    }

    if (normalizedWebsite) {
      try {
        const parsedWebsite = new URL(normalizedWebsite);
        if (parsedWebsite.protocol !== "http:" && parsedWebsite.protocol !== "https:") {
          throw new Error("Unsupported website protocol");
        }
      } catch {
        setError("Enter a valid website URL, including https://.");
        return;
      }
    }

    if (normalizedIndustry.length > 120) {
      setError("Industry must be 120 characters or fewer.");
      return;
    }

    if (companySize.length > 80) {
      setError("Company size must be 80 characters or fewer.");
      return;
    }

    if (!accessToken) {
      router.replace("/");
      return;
    }

    setSaving(true);

    try {
      const response = await fetch(`${getBackendUrl()}/api/auth/create-workspace`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          name: normalizedName,
          slug: normalizedSlug,
          organizationDetails: {
            ...(normalizedWebsite ? { website: normalizedWebsite } : {}),
            ...(normalizedIndustry ? { industry: normalizedIndustry } : {}),
            ...(companySize ? { companySize } : {}),
          },
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
        workspace?: { id?: string; name?: string; slug?: string };
      };

      if (response.status === 401) {
        router.replace("/");
        return;
      }

      if (response.status === 409) {
        setError("That workspace URL is already in use. Choose a different URL.");
        return;
      }

      if (!response.ok) {
        setError(payload.message ?? "We couldn't save your organization details. Please try again.");
        return;
      }

      const createdWorkspaceId = payload.workspace?.id;
      if (!createdWorkspaceId) {
        setError("Workspace was created, but its identifier was missing from the response. Please refresh and check your workspaces.");
        return;
      }

      router.push(`/connect-workspace?workspaceId=${encodeURIComponent(createdWorkspaceId)}`);
    } catch (submitError) {
      console.error("Organization details submission failed:", submitError);
      setError("Unable to reach RunbookAI. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  if (!mounted) return null;

  return (
    <AuthShell theme={theme} onToggleTheme={toggleTheme}>
      <div className="w-full max-w-[448px] mx-auto flex-1 flex flex-col justify-center py-gutter-md gap-gutter-lg overflow-y-auto overflow-x-hidden pr-2">
        <div className="flex flex-col gap-gutter-sm">
          <div className="flex items-center gap-2">
            <span className="font-label text-label-sm tracking-[0.14em] uppercase text-light-primary dark:text-dark-primary">
              Workspace setup
            </span>
            <span className="h-px flex-1 bg-light-outline-variant dark:bg-dark-outline-variant" />
            <span className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
              01 / 03
            </span>
          </div>

          <div className="h-1.5 rounded-full overflow-hidden bg-light-surface-container-high dark:bg-dark-surface-container-high">
            <div className="h-full w-1/3 rounded-full bg-light-primary dark:bg-dark-primary" />
          </div>

          <header className="flex flex-col gap-2 pt-2">
            <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
              Tell us about your organization
            </h1>
            <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
              Set up the RunbookAI workspace your team will use to investigate and coordinate incidents.
            </p>
          </header>
        </div>

        {checkingSession ? (
          <div className="flex items-center justify-center py-10" role="status" aria-label="Checking your session">
            <span className="w-7 h-7 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-gutter-md">
            <label className="flex flex-col gap-1.5">
              <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                Workspace name <span className="text-light-error dark:text-dark-error">*</span>
              </span>
              <input
                id="workspace-name"
                name="workspaceName"
                type="text"
                autoComplete="organization"
                required
                minLength={2}
                maxLength={100}
                placeholder="Acme Engineering"
                value={workspaceName}
                onChange={(event) => handleWorkspaceNameChange(event.target.value)}
                className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none"
              />
              <span className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                This is the name your team will see in RunbookAI.
              </span>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                Workspace URL
              </span>
              <div className="flex items-center rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low focus-within:border-light-primary dark:focus-within:border-dark-primary focus-within:ring-1 focus-within:ring-light-primary dark:focus-within:ring-dark-primary">
                <span className="pl-3.5 font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant whitespace-nowrap">
                  workspace /
                </span>
                <input
                  id="workspace-slug"
                  name="workspaceSlug"
                  type="text"
                  autoComplete="off"
                  required
                  maxLength={63}
                  value={slug}
                  onChange={(event) => handleSlugChange(event.target.value)}
                  aria-describedby="workspace-slug-help"
                  className="min-w-0 flex-1 px-1 py-2.5 rounded-r bg-transparent text-body-md text-light-on-surface dark:text-dark-on-surface focus:outline-none"
                />
              </div>
              <span id="workspace-slug-help" className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Lowercase letters, numbers and single hyphens.
              </span>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                Company website <span className="font-body text-light-on-surface-variant dark:text-dark-on-surface-variant">(optional)</span>
              </span>
              <input
                id="organization-website"
                name="website"
                type="url"
                autoComplete="url"
                placeholder="https://company.com"
                value={website}
                onChange={(event) => setWebsite(event.target.value)}
                className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
              <label className="flex flex-col gap-1.5">
                <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                  Industry <span className="font-body text-light-on-surface-variant dark:text-dark-on-surface-variant">(optional)</span>
                </span>
                <input
                  id="organization-industry"
                  name="industry"
                  type="text"
                  maxLength={120}
                  placeholder="Software & technology"
                  value={industry}
                  onChange={(event) => setIndustry(event.target.value)}
                  className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none"
                />
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                  Company size <span className="font-body text-light-on-surface-variant dark:text-dark-on-surface-variant">(optional)</span>
                </span>
                <select
                  id="organization-company-size"
                  name="companySize"
                  value={companySize}
                  onChange={(event) => setCompanySize(event.target.value)}
                  className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none"
                >
                  <option value="">Select size</option>
                  {COMPANY_SIZES.map((size) => (
                    <option key={size} value={size}>{size}</option>
                  ))}
                </select>
              </label>
            </div>

            {error && (
              <div role="alert" aria-live="polite" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
                <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0" aria-hidden="true">error</span>
                <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={saving || checkingSession || !accessToken}
              className="w-full inline-flex items-center justify-center gap-2 px-gutter-lg py-3 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary disabled:opacity-60 transition-opacity"
            >
              {saving && (
                <span className="w-4 h-4 rounded-full border-2 border-light-on-primary dark:border-dark-on-primary border-t-transparent anim-spin" aria-hidden="true" />
              )}
              <span className="font-label text-label-lg">
                {saving ? "Saving workspace…" : "Continue to connect Slack"}
              </span>
              {!saving && <span className="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_forward</span>}
            </button>

            <p className="text-center font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
              You can invite teammates after connecting Slack.
            </p>
          </form>
        )}
      </div>
    </AuthShell>
  );
}
