# Deals-Aholic repository management policy

## Official repository

- Official local repository: `/Users/kethyayers/Documents/Codex/dealsaholic-site`
- GitHub repository: `kassis28-coder/dealsaholic-site`
- Production branch: `main`

## Required workflow

- Verify the repository path and `origin` remote before starting work.
- Fetch `origin` and check for incoming changes before modifying code.
- Start new work from the latest `origin/main`, while preserving unpublished local changes safely.
- Never create another permanent repository clone without the owner's permission.
- Never overwrite existing production changes.
- Consolidate approved changes into one production deployment whenever practical to minimize Netlify credits.
- Never force-push.
- Never deploy or submit mobile builds without the owner's approval.
- Keep mobile refreshes on the shared cached API; do not trigger a fresh deal-fetching job on app launch.
- Do not delete redundant clones, worktrees, branches, stashes, or files without explicit approval.

## Before pushing or deploying

- Review the complete diff against `origin/main`.
- Validate Netlify function syntax, backend tests, TypeScript, and Expo configuration.
- Check affiliate URLs, retailer classification, active/expired filtering, pagination, and search behavior.
- Confirm scheduled automation definitions are unchanged unless explicitly approved.
- Verify the live API before submitting any mobile build.
- Push once and trigger at most one production deployment for an approved batch of changes.

## Sensitive local build files

- Keep local Firebase configuration files out of commits unless explicitly approved.
- Never expose credentials, tokens, signing material, or private environment values in chat, logs, or commits.
