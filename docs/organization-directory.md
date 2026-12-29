# Organization directory

The platform owner opens **Organizations** at [admin.adchecked.com/organizations](https://admin.adchecked.com/organizations). Employees, customer portals, demo users and API partners have no directory access.

- In **Organizations**, select a company to edit its contact or follow a link to its offers, publishers, portal accounts or integrations. An organization can be both an advertiser and a publisher.
- In **Offers**, open a row to edit the name, website, vertical, owning organization and publisher list. Check **Offer details confirmed** once the advertiser confirms the details. An unconfirmed label is a suggestion. **New offer** creates a directory record only.
- In **Portal accounts**, assign each advertiser portal or publisher membership to its organization. Multiple rows can represent one shared login. Assigning a portal account and editing an offer's publisher list are separate actions.
- In **API integrations**, associate a partner with its organization and offers. Check **Live configuration** for the current allowed offers, shared history and scopes on active keys. A suspended partner cannot use those permissions.

## Data boundaries

The directory stores its editable records in `directoryEntries`. Directory associations describe business relationships. The existing account tables, offer profiles and partner permissions still control access and review behavior. Editing a record cannot issue an invitation, change a login, enable an offer, run a review or grant access. In particular, record a future Home offer here without moving any historical ACP Auto or Home reviews.

The internal Convex mutation `directory:initialize` creates missing directory records from the current roster in one transaction. Repeating it preserves saved edits. Source IDs keep similarly named companies and API accounts separate. Only the four known Digital Nudge memberships share an initial company with the ACP owner. API owners begin unassigned.

New source records appear on the next directory read, even before initialization. Live details reflect the source each time the directory loads. Saved relationship lists stay as edited when live memberships or permissions change. Compare the read-only details before updating them. Concurrent edits to the same saved record require a reload. The directory currently supports up to 2,000 combined entries and fails explicitly if it cannot load a complete roster.
