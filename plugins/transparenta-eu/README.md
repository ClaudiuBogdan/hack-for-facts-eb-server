# Transparenta.eu plugin for ChatGPT and Codex

The directory package connects to the public Transparenta.eu MCP server at `https://api.transparenta.eu/api/v1/mcp` using Streamable HTTP. Choose **With MCP** and **No authentication**. Reviewers can query the public datasets without a Transparenta.eu account.

## Build the upload

Run from the server repository root with Python 3:

```sh
python3 scripts/package-chatgpt-plugin.py
unzip -t dist/transparenta-eu.zip
```

Upload `dist/transparenta-eu.zip`. It contains `plugin.json`, `mcp.json` and `assets/logo.png` at their expected paths. The plugin uses the same rounded gem as the app sidebar and mobile dock. Its 256 × 256 PNG preserves the aspect ratio of the client’s `public/logo.png` on a transparent background.

## Test and record the walkthrough

Add the production URL as a custom MCP server in ChatGPT. Use a fresh chat with only this plugin enabled. Run the five positive and three negative prompts in [the review cases](plugin.json) and check the results on desktop and mobile. The reference figures help reviewers check the entity, period, units and denominator. Data releases can revise the figures.

Record the cases in ChatGPT, including resolving the ambiguous locality, following a procurement source link and handling a request to change a public record. Show an inline result on a narrow screen. Add the reviewer-accessible recording URL in **Review details** or set `extensions.com.openai.review.demo_recording_url` and rebuild. Test the link while signed out.

The inline widgets display entity search, an entity profile, budget rankings, a budget time series and a classification breakdown. Transparenta.eu serves each as a self-contained MCP resource. The client hosts the sandbox, and links open through the client. These resources have no nested third-party frames. This description can be used if the portal asks about embedded pages.

During a rollout, fresh tool discovery points to the current content-hashed widgets. The five widget URLs from the previous release also return the corrected views when fetched again. A host can keep displaying HTML it already cached, which can show incomplete searches as empty, unavailable document counts as zero, or whole amounts in a per-resident ranking. Refresh the connector’s tool definitions and open a fresh result before recording the walkthrough. The current snapshot view labels older saved results when their flow coverage cannot be verified and shows no document count. It never adds different kinds of money, also for a saved result that carries such a sum. [OpenAI widget versioning](https://developers.openai.com/plugins/build/chatgpt-ui)

## Submit for review

1. Select the owning OpenAI organization and project. Choose the verified individual or business that will publish. The portal sets the public developer name from this choice. The submitter needs organization ownership or Apps Management Write access. [Open the Plugins dashboard](https://platform.openai.com/plugins).
2. Upload the ZIP through **With MCP** and inspect **Metadata & Skills**. Confirm the English listing, category, icon and public links. The support page is the [Transparenta.eu Site Feedback forum](https://forum.transparenta.eu/c/site-feedback/2).
3. Under **MCPs**, connect the production URL. Serve the portal’s exact plain-text verification token at the challenge URL it displays, then verify, connect and wait for the tool scan. If the challenge URL is occupied, use an eligible origin offered by the portal or contact OpenAI. Fix required findings and rescan.
4. Open **Review details** and confirm the imported test cases, release notes and video. To edit imported cases, change `plugin.json`, rebuild and upload again. The package requests availability in all supported countries. The publisher confirms the tool behavior, data practices and required attestations.
5. Select **Submit for review** when the production tests and the publisher’s decisions are complete. After approval, **Publish plugin** makes the listing public. Later package updates use the same plugin and a new version.

### Publisher decision about age eligibility

The current site terms set a minimum service age of 16. OpenAI asks that plugins be suitable for a general audience including ages 13–17. Before attesting, confirm how the terms apply to anonymous access from ChatGPT, particularly for ages 13–15. If different terms are needed for this use, publish the owner-approved terms and update the listing link before review. [Transparenta.eu terms](https://transparenta.eu/terms) · [OpenAI plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines).

The portal sets the publishing identity. Enter the reviewer-accessible recording URL in Review details if the package does not include it. The live challenge and OpenAI review take place in the dashboard. [Packaging reference](https://developers.openai.com/plugins/build/plugins) · [Submission instructions](https://developers.openai.com/plugins/deploy/submission).
