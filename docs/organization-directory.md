# Organization directory

The platform owner opens **Organizations** at [admin.adchecked.com/organizations](https://admin.adchecked.com/organizations). Employees, customer portals, demo users and API partners have no directory access.

- In **Organizations**, select a company to edit its contact or follow a link to its offers, publishers, guideline sets, portal accounts or integrations. An organization can be both an advertiser and a publisher. Check **Agency** to record oversight and link the publishers it supports without requiring an owned offer.
- In **Offers**, open a row to edit the name, website, vertical, owning organization and publisher list. Check **Offer details confirmed** once the advertiser confirms the details. An unconfirmed label is a suggestion. **New offer** creates a directory record only.
- In **Guidelines**, create a named set of official guidelines and optional internal rules. Assign it to one or more offers from the same organization, or choose a set in the offer editor. Each offer links to one set at a time. Changing an offer's owner clears its set. Saving changes to a shared set updates every directory reference. Use **Duplicate saved set** to customize an independent copy. Earlier versions are read-only.
- In **Portal accounts**, assign each advertiser portal or publisher membership to its organization. Multiple rows can represent one shared login. Assigning a portal account and editing an offer's publisher list are separate actions.
- In **API integrations**, associate a partner with its organization and offers. Check **Live configuration** for the current allowed offers, shared history and scopes on active keys. A suspended partner cannot use those permissions.

## Preview all three portals

Select **Preview portals** on Platform overview or in Organizations. The [owner preview](https://admin.adchecked.com/organizations?preview=portals) starts with a copy of the directory. Switch roles and organizations in the top bar. Reset, refresh or leave to discard all simulated changes.

- **Advertiser** lets you create an offer, choose or customize guidelines, link publishers and try a company-wide submission setup. A guideline shared across offers updates all those previews. Only the preview copy changes.
- **Publisher** shows linked destinations. One is selected automatically. Choose a sample or enter a draft to simulate a submission without uploading files or visiting a URL. File selection uses only the file name. No creative analysis runs. The offer supplies its category. An additional agency check receives a separate decision.
- **Agency** lets you link publishers, pick general standards and add category rules. For an empty agency like Rezono, select **Try sample setup**, then **Try as publisher**. Choose an Auto offer and check the option to include the agency. Open each review from the simulated receipt and switch back to Publisher to compare decisions.

The preview uses existing owner-only directory reads. There is no impersonation, permission change, new login, messaging, review job or write to the directory. Publisher membership warnings reflect the current portal where linked. A preview of a directory relationship does not establish live access.

## Preview submissions in the directory

Open an organization and use **Submission settings**. Offer-specific submissions use that offer's saved set. Choose general review guidelines to accept submissions under the company or agency name. For companies with offers, **Accept general submissions only** hides individual destinations in the preview. General and agency reviews cover only that scope. Neither grants individual offer approval.

Optional category rules supplement the general set. Select an example offer in the owner view to see its category applied automatically. An unknown category with extra rules needs a reviewer. The preview models that hold without sending any creative for review. Use **Preview as publisher** to filter offers by directory links. A single destination needs no picker. Existing publisher and advertiser screens still use the live configuration.

## Data boundaries

The directory stores relationships in `directoryEntries` and keeps policy text and rules in `directoryGuidelineVersions`. Only the owner can retrieve a specific version. The existing account tables, offer profiles and partner permissions still control access and review behavior. Editing a record cannot issue an invitation, change a login, enable an offer, run a review or grant access.

The internal Convex mutation `directory:initialize` creates missing directory records from the current roster in one transaction. Repeating it preserves saved edits. Source IDs keep similarly named companies and API accounts separate. Only the four known Digital Nudge memberships share an initial company with the ACP owner. API owners begin unassigned.

After initialization, `directory:initializeLibrary` adds Home Coverage Pro under Digital Nudge with no inherited publishers or rules. Historical Home reviews stay under ACP. Rezono's empty, disabled workspace is retained as a portal and excluded from business offers. Its agency links start empty. Its live portal role remains visible under **Portal accounts**.

The same transaction copies the existing default and applicable active Auto and Home rules for the four built-in workspaces. It records the source versions, assigns matching Auto sets and leaves Home sets available for later assignment. A missing Home policy never falls back to Auto. These are independent copies. Repeating the import skips existing sets and preserves later edits. Live guideline changes do not refresh the copies.

The subsequent internal mutation `directory:splitCoverage` takes the reviewed combined ACP directory v1 and creates ACP v2 and HCP v1 in one transaction. It preserves the historical document and each category's relevant imagery exceptions. HCP uses the Home/Renters section and shared rules. It omits the driving-record language, Auto pricing and brand-specific approval terms. Confirm Home pricing, savings, discounts, disclosure amount and branding before live use. HCP inherits no publishers. The operation refuses conflicting assignments or an edited source. Repeating it after the split preserves later changes.

New source records appear on the next directory read, even before initialization. Live details reflect the source each time the directory loads. Saved relationship lists stay as edited when live memberships or permissions change. Compare the read-only details before updating them. Concurrent edits to the same saved record require a reload. The directory currently supports up to 2,000 combined entries and fails explicitly if it cannot load a complete roster.
