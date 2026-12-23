# Inline GET queries in github_api

## Status
Accepted. Supersedes only the tool input restriction in decision 2 of the 2026-11-26 REST path canonicalization ADR.

## Context
Agents sometimes append pagination or state filters to a GET path. Treating these as policy denials stops otherwise authorized work.

## Decision
Split simple form-encoded key=value pairs at the tool boundary before passing the unchanged path to canonicalRestPath. Reuse the client API rawQuery pipeline for classification, caching and transport. Nonempty explicit params take precedence.

## Consequences
Bare delimiters, raw slashes in values, fragments and inline queries on writes still fail validation. Use params for complex values. No additional actions or repository access are granted.
