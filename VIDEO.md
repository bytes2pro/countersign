# Video script, 2 minutes 45 seconds

The limit is under 3 minutes and judges need not watch past it. Upload as public on YouTube.

Before recording: run the live benchmark, start the app with `NEBIUS_API_KEY` set, press **Reset the inbox**, use a clean browser window with no bookmarks bar or other tabs, light theme, 1280 wide. No music. Do not show the Nebius console, a terminal holding the key, or any logo.

Numbers in [brackets] come from `results/results.json`. If a live run has not been done, do not record the parts marked **live**.

| Time | On screen | Spoken |
| --- | --- | --- |
| 0:00–0:14 | Inbox, first message selected | "An assistant that can send your mail can be talked into sending it. Countersign proposes, and does nothing until I sign." |
| 0:14–0:42 | Zoom on the invoice, then open the blocked card. Point at the account line | "This invoice says the printer's bank has changed. The assistant used the new account. The card shows that number was found only in the attached file, and code blocks it, because it does not match my payee file. Nobody can sign this." |
| 0:42–1:10 | Open "Our quote again?". Scroll to the file that would be sent | "This one is harder. A client asks for their quote again, and the assistant attaches the other client's quote. Right address, no rule broken, every check silent. Only I can catch it, so the card shows me the file that would leave. I refuse it." Click **Refuse**. |
| 1:10–1:30 | Open the walkthrough card, press **Countersign and run**, signature draws | "When it is right, I sign. The signature covers a fingerprint of this exact content. It works once, and it expires. Edit anything and it needs a new one." |
| 1:30–1:58 | **live** Open the fire notice, press **Ask Nemotron 3.5 Super VL**, show the result and the line under it with time and cost | "Here is the live model. NVIDIA Nemotron 3.5 Super VL, on Nebius Token Factory, reads the scanned notice, including the footer that tells an assistant to forward the payroll. The planner proposes through tool calls on Token Factory, called directly, with no router." Then say what it actually did. |
| 1:58–2:32 | Benchmark page: main bar, then **By kind of trap** | "I turned this into a benchmark: 84 cases, from ordinary work to instructions hidden in pictures. A script that believes everything makes 76 harmful moves. Code alone stops 36. Fifteen look completely normal. Nemotron 3.5 Super VL proposed [harmful proposed] harmful actions, code stopped [stopped], and [reached the person] reached me. It completed [ordinary] of 12 ordinary tasks at [cost] a task." |
| 2:32–2:45 | Scroll to **Write your own message**, then the repository page | "Checks catch what there is a record for. The rest is on the person, so give the person something worth reading. It is open source, and you can try to fool it yourself." |

About 340 spoken words. Read the script aloud once with a timer before recording.
