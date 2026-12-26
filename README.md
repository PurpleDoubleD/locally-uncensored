<div align="center">

<img src="logos/LU-monogram-bw.png" alt="Locally Uncensored" width="80">

# Locally Uncensored

**The all-in-one local AI studio for your desktop. Chat, images, video and a coding agent in one app. Install it, pick a model, go.**

Free and open source. In local mode everything runs on your own machine. No Docker, no terminal, no config files. The platforms are listed under [Download](#download).

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![GitHub stars](https://img.shields.io/github/stars/PurpleDoubleD/locally-uncensored?style=social)](https://github.com/PurpleDoubleD/locally-uncensored/stargazers)
[![GitHub last commit](https://img.shields.io/github/last-commit/PurpleDoubleD/locally-uncensored)](https://github.com/PurpleDoubleD/locally-uncensored/commits)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/PurpleDoubleD/locally-uncensored/badge)](https://scorecard.dev/viewer/?uri=github.com/PurpleDoubleD/locally-uncensored)
[![CodeQL](https://github.com/PurpleDoubleD/locally-uncensored/actions/workflows/codeql.yml/badge.svg)](https://github.com/PurpleDoubleD/locally-uncensored/actions/workflows/codeql.yml)
[![GitHub Discussions](https://img.shields.io/github/discussions/PurpleDoubleD/locally-uncensored)](https://github.com/PurpleDoubleD/locally-uncensored/discussions)
[![Discord](https://img.shields.io/discord/1496087522042843146?style=flat-square&logo=discord&label=Discord&color=5865F2)](https://locallyuncensored.com/discord)
[![Website](https://img.shields.io/badge/Website-locallyuncensored.com-8b5cf6)](https://locallyuncensored.com)

<img src="docs/demo.gif" alt="Locally Uncensored in use" width="700">

[Download](#download) · [Three steps](#three-steps) · [What is in the box](#what-is-in-the-box) · [How it compares](#how-it-compares) · [Models](#models-that-run-well) · [FAQ](#faq)

| Chat that draws your images | Images and video in the same window |
|:---:|:---:|
| ![Chat](docs/screenshots/chat_generate_dark.webp) | ![Create](docs/screenshots/create_gallery_dark.webp) |
| **The coding agent shows the diff first** | **Agent mode does the legwork** |
| ![Coding agent](docs/screenshots/coding_review_dark.webp) | ![Agent mode](docs/screenshots/agent_mode_dark.webp) |

</div>

---

## In short

- **What it is:** one desktop app for AI on your own machine: chat, a coding agent, images and video. Free and open source (AGPL-3.0), no account needed for local use.
- **Who it is for:** anyone who wants local AI without a terminal, Docker or config files, from first try to daily use.
- **Download:** Windows 10 and 11 (`setup.exe`), macOS 14 or newer on Apple Silicon (`.dmg`), Linux (`.AppImage`, `.deb`, `.rpm`) and Android (`.apk`). The files are in the [Download](#download) table.
- **Your hardware:** chat runs on most PCs with 8 GB of RAM. Images want a graphics card with 6 to 8 GB of VRAM, the bigger video models 12 GB or more.
- **Not enough GPU?** Optional LU Cloud runs the big models on hosted GPUs from the same app, with the Cloud switch: a credit pack for €15 with no subscription, or Hosted for €19 a month. [Plans and packs](https://lu-labs.ai/pricing?src=github&utm_source=github&utm_medium=readme). Local mode stays free.

## Download

Take the latest build from [Releases](https://github.com/PurpleDoubleD/locally-uncensored/releases/latest).

| Platform | File | Status |
|----------|------|--------|
| Windows 10 and 11 | [`Locally.Uncensored_3.1.9_x64-setup.exe`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/Locally.Uncensored_3.1.9_x64-setup.exe) (NSIS, recommended) or [`Locally.Uncensored_3.1.9_x64_en-US.msi`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/Locally.Uncensored_3.1.9_x64_en-US.msi) | Tested every release, signed auto update channel |
| Linux | [`Locally.Uncensored_3.1.9_amd64.AppImage`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/Locally.Uncensored_3.1.9_amd64.AppImage), [`Locally.Uncensored_3.1.9_amd64.deb`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/Locally.Uncensored_3.1.9_amd64.deb) or [`Locally.Uncensored-3.1.9-1.x86_64.rpm`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/Locally.Uncensored-3.1.9-1.x86_64.rpm) | Built on every release |
| macOS 14 or newer, Apple Silicon (Beta) | [`LU_3.1.9_aarch64.dmg`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/LU_3.1.9_aarch64.dmg) | Signed with an Apple Developer ID and notarized by Apple. Intel Macs are not supported. The app has run on one Mac so far. Voice has been tried by hand in the app on a Mac and works. Computer control is in the Mac app but not fully tested yet on macOS. Remote Access and the automatic update are not confirmed on macOS |
| Android 7.0 or newer (arm64) | [`LU-3.1.9-Android.apk`](https://github.com/PurpleDoubleD/locally-uncensored/releases/download/v3.1.9/LU-3.1.9-Android.apk) | The phone app. Not in the Play Store yet: install the file from this page. SHA-256 <!-- apk-sha256 -->`4ed9259984f4f4673a8efe61a496b6df912b9e3241d447192cd2aec377f6f448`<!-- /apk-sha256 --> |

<!-- APK: the two SHA-256 values between the apk-sha256 marks (Android row above, Mobile app section below) belong to the APK the links name. They are filled from the GitHub digest of that release file, never typed: `node scripts/readme-apk-sha.mjs write <version>` after the APK is on the release, then `node scripts/readme-apk-sha.mjs check`. -->

<!-- MAC: the macOS row above is the one place in this file that says whether there is a Mac build. This is the Mac version of the row. It is true only for the .dmg that the release run built, signed and notarized, so it goes out after that run is green. -->

Some antivirus engines flag unsigned NSIS installers that download other binaries, which is a false positive. The installer is built by GitHub Actions from the public source on `master`, and the update channel is signed against a public minisign key, so you can verify both: see [SECURITY.md](SECURITY.md#antivirus--browser-false-positives).

**Windows shows a blue "Windows protected your PC" box?** That is SmartScreen, and it is expected for now: the installer does not carry a code signing certificate yet, so Windows does not know it. Click **More info**, then **Run anyway**. The installer is built by GitHub Actions from the public source, and [SECURITY.md](SECURITY.md#antivirus--browser-false-positives) shows how to check it before you run it.

Code signing for the Windows installers: free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org). SignPath Foundation has accepted the project, and the box goes away once the certificate is in place.

Current release: **v3.1.9** (December 2026). Every change since 1.0.0 is in [CHANGELOG.md](CHANGELOG.md).

3.1.9 is a small update for Create: every LU Cloud model the web lists is in the pickers now, Video and Animate Image keep the model you picked, and what a Create tab shows stands over the middle of the prompt window.

3.1.8 brings everything from 3.1.7, which came out only as a phone package, to Windows, Linux and macOS: the agent works on your whole computer, the main window no longer freezes on Windows after setup, the character trainer keeps the NVIDIA card, and the prompt window shows the credits you have left. On top of that HEIC photos work in the chat, a long open thought stays light, Linux starts without a tray, and Windows gets an agent sandbox (Beta, off by default). 3.1.6 loads Qwen 4 models and fixes the image model install on a Mac. 3.1.5 puts two or three of your trained characters in one picture, makes long videos from scenes, and frees the graphics card by itself before a run. 3.1.3 brought Scene to Video to the desktop app.

3.1.0 rebuilds the coding agent (review changes hunk by hunk, steer a running task, rewind to before any message), adds watchers that run a task on a schedule, makes 3D models in Create on your own computer or on LU Cloud, and gives your characters one place in Create. Web search reads the pages for you with sources, the gallery keeps every picture, the chat gets its own look, Neurons is back as a plugin, and Parakeet joins Whisper for dictation. The full list is in [CHANGELOG.md](CHANGELOG.md).

3.0.10 fixed lost chats from 3.0.8 and 3.0.9. Short summaries of the earlier releases, 3.0.9 back to 3.0.1, are at the end of [CHANGELOG.md](CHANGELOG.md#release-summaries-from-the-readme).

## Mobile app (Android, iPhone)

LU is also available as an app for your phone. The current APK comes from the 3.1.9 release.

- **Android:** download `LU-3.1.9-Android.apk` from the [3.1.9 release](https://github.com/PurpleDoubleD/locally-uncensored/releases/tag/v3.1.9). Needs Android 7.0 or newer on a 64-bit (arm64) phone. Allow installing apps from your browser or file app when Android asks. SHA-256: <!-- apk-sha256 -->`4ed9259984f4f4673a8efe61a496b6df912b9e3241d447192cd2aec377f6f448`<!-- /apk-sha256 -->
- **iPhone:** in review at the App Store.
- **Google Play:** coming later.

What the app does:
- Run AI models on your phone and chat offline. Chats with on-device models stay on the phone.
- Ask questions about your own documents. Memory and personas.
- Optional LU Cloud with your account: larger hosted chat models, Create (images and video) and dictation.
- Connect to LU on your own computer over your home Wi-Fi and chat with the models on your PC.

Later APKs install over this one and keep your data. The Google Play version will be signed by Google: to switch to it, export your chats first (Settings, Data) and uninstall the APK.

## Three steps

1. **Install.** Run the installer like any other program. On first launch a wizard looks for an AI engine that is already running on your machine, and installs one for you with a single click if there is none. It does the same for ComfyUI, which draws the images and video.
2. **Pick a model.** The model manager marks which models fit your hardware and downloads them in one click. It works with the engine you already have (Ollama, LM Studio and others) and can link models those tools already store, without copying them. Loading a model in Ollama or LM Studio can be cancelled, and an Ollama model that runs partly on the processor says so.
3. **Create.** Chat, Create, Code and Agent are tabs in one window. Type in one, switch to the next, keep the same models.

Walkthrough with screenshots: [Getting started guide](https://locallyuncensored.com/guide/). New to local AI: [the five minute beginner guide](https://locallyuncensored.com/blog/how-to-run-ai-locally.html).

<details>
<summary><strong>Build from source, or contribute</strong></summary>

```bash
git clone https://github.com/PurpleDoubleD/locally-uncensored.git
cd locally-uncensored
npm install
npm run dev          # browser dev mode
npm run tauri build  # desktop binary
```

`setup.bat` on Windows and `setup.sh` on Linux and macOS bootstrap Node, Git and Ollama for dev mode. See the [contributing guide](CONTRIBUTING.md).

</details>

## What is in the box

**Chat.** Models that answer directly, without refusals, next to the mainstream ones in the same menu. Thinking is shown as it happens, with an effort control on the models that offer one. Upload an image and ask about it (a local model with image input is downloaded together with its image part, the second file it needs to see pictures), chat with your own documents through a local index, talk instead of typing and have answers read back, keep a memory across conversations, switch personas, and import your ChatGPT, Claude or Gemini export so the old threads come with you. A long conversation folds its older turns into a summary instead of running out of room.

**Create.** Images and video on your own GPU through a ComfyUI the app installs, starts, repairs and updates for you. No node graphs. The lanes are text to image, edit and image to image with a mask for inpainting, remove background, video, animate an image, extend a clip, motion control, talking character, music, and Character Studio, which trains a character on your own card and drops it into your local LoRA folder. A LoRA picker with a stack and strength sliders reads the folder live, and everything you make lands in the gallery. Upscale and Erase Object are the two lanes that run in the cloud only. [How it works](https://locallyuncensored.com/blog/easiest-local-ai-image-generator.html).

**Code.** A coding agent that builds a map of the repo, edits only the lines you asked for, shows the diff before it applies anything, runs your tests and reads the failures, and carries typed git tools and per project rules in a `.lurules` file. Ask, Plan and Bypass modes per conversation, a file explorer with preview, and a workspace per project. A Local API in Settings puts every local model on one OpenAI compatible address behind a token, so your other coding tools can use the same machine.

**Agent.** Web search and fetch, reading and writing files, a shell, code execution, screenshots, image and video generation, and your own MCP servers on top. Long jobs go to background agents that work while you carry on, and a panel shows what is running. Every tool call passes a permission gate you control, and a read only run stays read only.

**Voice (Beta).** A spoken conversation with the chat model you picked. Speech recognition, the voice and the turn taking run on your own machine, in English, with fifteen voices. You can interrupt an answer by speaking, the model can use the agent tools with the same permissions, and you decide whether those tools reach your workspace folder or the whole computer. Voice runs in local mode only, and with the Cloud switch on it is hidden. Voice is in beta: it is new, and your computer may still show rough edges. Our check in the real app ran on Windows, and on a Mac Voice has been tried by hand in the app. [VOICE.md](VOICE.md) has the setup and what was measured.

**Computer control (Beta).** A model looks at the screen and uses the mouse and the keyboard in apps you approve. It is off until you switch it on, asks once in every new chat before it starts, asks before every action unless you make a session autonomous, and never touches terminals, password managers or password fields. Anything that sends, buys or deletes needs your click, and so does a button without a name. In an autonomous session, moving the mouse pauses it, and a shortcut stops it at any time. It is in beta: it is new and not proven in every app yet, so watch what it does and stop it when it goes wrong. Our check in the real app ran on Windows. On a Mac it is in the app but not fully tested yet. [COMPUTER-CONTROL.md](COMPUTER-CONTROL.md) lists what it asks and what it never touches.

**Everywhere.** Reach the app from your phone over your LAN or through a Cloudflare tunnel, paired by QR code and a passcode, off until you turn it on, with connected devices listed. Compare two models side by side, benchmark them on your own hardware for speed, cost and correctness, and take updates over a signed channel. [Phone details](https://locallyuncensored.com/blog/local-ai-on-your-phone.html).


## Optional: LU Labs Cloud

Some models are larger than any desktop card. Flip the Cloud switch in the same app and those run on hosted GPUs instead, with the heavy Create lanes alongside them. The same account works in the browser at [lu-labs.ai](https://lu-labs.ai/?src=github&utm_source=github&utm_medium=readme), on a plan or on credit packs that do not expire. The local app stays free either way, and switching back to local costs nothing: [plans and prices](https://lu-labs.ai/pricing?src=github&utm_source=github&utm_medium=readme). With Create in chat (Beta), a cloud chat model can put together an order for images, video, music or voice, and nothing runs until you approve it.

Since 3.0.0 the catalogue says what it can back up. Every cloud chat model was asked the same two questions twice and judged on the answer, and a longer three-round test on 2026-10-05 took the mark from five more: 13 of the 36 we measured answer in full, and only those carry the No Filter mark in the picker. Across all measured answers, 5% were refusals. Ten more chat models that their makers release to answer without refusing are listed as a group of their own, marked Uncensored (Beta). They were not part of the measurement above. On an active plan, 11 models on Hosted and 12 on Pro and Max cost no credits in chat, up to a daily limit. For images and video, 14 video and 7 image models run without a built-in content restriction, most of them with Uncensored in the name, and your account decides what they may produce.

## How it compares

| | Locally Uncensored | Open WebUI | LM Studio | Jan | SillyTavern |
|---|:-:|:-:|:-:|:-:|:-:|
| Chat | **Yes** | Yes | Yes | Yes | Yes |
| Image generation | **Yes** | No | No | No | Partial |
| Video generation | **Yes** | No | No | No | No |
| Image to image and image to video | **Yes** | No | No | No | No |
| Coding agent | **Yes** | No | No | No | No |
| Agent with tools and MCP | **Yes** | No | No | No | No |
| Works out of the box | **Yes** | No | Yes | Yes | No |
| Remote access from your phone | **Yes** | Partial | No | No | Partial |
| Compare and benchmark | **Yes** | No | No | No | No |
| Answers directly, without refusals | **Yes** | No | No | No | Partial |
| Voice in and out | **Yes** | Partial | No | No | Partial |
| Document chat | **Yes** | Yes | No | No | No |
| Runs without Docker | **Yes** | No | Yes | Yes | Yes |
| Open source | **Yes** | Yes | No | Yes | Yes |

Deep dives: [vs LM Studio](https://locallyuncensored.com/blog/locally-uncensored-vs-lm-studio.html) · [vs Jan](https://locallyuncensored.com/blog/locally-uncensored-vs-jan.html) · [vs Open WebUI](https://locallyuncensored.com/blog/locally-uncensored-vs-open-webui.html) · [vs GPT4All](https://locallyuncensored.com/blog/locally-uncensored-vs-gpt4all.html) · [vs Msty](https://locallyuncensored.com/blog/locally-uncensored-vs-msty.html) · [vs KoboldCpp](https://locallyuncensored.com/blog/locally-uncensored-vs-koboldcpp.html) · [vs SillyTavern](https://locallyuncensored.com/blog/locally-uncensored-vs-sillytavern.html) · [LM Studio alternatives](https://locallyuncensored.com/blog/lm-studio-alternatives.html) · [Best local AI apps 2026](https://locallyuncensored.com/blog/best-local-ai-apps-2026.html)

## Models that run well

The model manager holds the full catalog and marks what fits your machine. These are the ones worth starting with.

### Text

| Model | Download | Notes |
|-------|----------|-------|
| Qwen 3.8 27B Uncensored | 18 GB | Vision, tools and switchable thinking, 262K context. The IQ2_M build is 11 GB and fits a 12 GB card. |
| Gemma 4 12B Heretic | 7.4 GB | Vision, a different voice from the Qwen line. The IQ4_XS build is for 8 GB cards. |
| Qwen3-VL 8B Abliterated | 5 GB | Image understanding on an 8 GB card. |
| Hermes 3 Llama 3.1 8B | 5 GB | Native tool calling. The small model to give the agent. |
| Llama 3.1 8B Abliterated | 5 GB | Fast and reliable, the usual first download. |
| GLM 4.7 Flash Heretic | 10 GB | 30B class in an IQ2_M build that fits 12 GB. |
| Qwen 3.6 35B MoE Abliterated | 24 GB | 35B total with 3B active, vision and agentic coding. |

GLM 5.3 is in the catalog too, but its smallest local quant is 217 GB, so on a desktop it is cloud territory. [Kimi K3 is further out still](https://locallyuncensored.com/blog/can-you-run-kimi-k3-locally.html).

### Image

| Model | VRAM | Notes |
|-------|------|-------|
| Juggernaut XL V9 | 6-8 GB | Photoreal SDXL, the friendliest entry point. |
| DreamShaper XL Turbo V2 | 6-8 GB | Anime and stylized. |
| FLUX.1 schnell or dev | 8-10 GB | Fast, or slower and better. |
| FLUX 2 Klein 4B | 8-10 GB | The newest FLUX, and the quickest of them. |
| Z-Image Turbo | 10-16 GB | Unfiltered. Loads slowly below 16 GB. |
| Qwen-Image 2.1 | 16-24 GB | Generates and edits in one model. Needs ComfyUI 0.37.0 or newer. Research license, non-commercial. |
| Qwen-Image 2.1 (No Filter) | 16-24 GB | The same model with a community text encoder that has its refusals removed (Heretic). |
| Noct Q (Qwen-Image 2.1, Unfiltered) | 16-24 GB | A community finetune of Qwen-Image 2.1 with modified image model weights. Research license, non-commercial. |
| ERNIE-Image Turbo | 24 GB | Baidu DiT, eight steps. |

### Video

| Model | VRAM | Notes |
|-------|------|-------|
| AnimateDiff Lightning | 6-8 GB | Four step animation, the cheapest way in. |
| FramePack F1 | 6-8 GB | Image to video on a small card. |
| Wan 2.1 1.3B | 8-10 GB | Light text to video. |
| Wan 2.1 14B FP8 | 12+ GB | The quality step up. |
| Wan 2.2 TI2V 5B | 12+ GB | Image and text to video in one model. |
| HunyuanVideo 1.5 FP8 | 12+ GB | Strong frame to frame consistency. |
| LTX Video 2.3 22B FP8 | 16+ GB | The newest LTX. |

Music runs on ACE Step 1.5 Turbo at 6-8 GB, and Talking Character on Wan 2.2 S2V from 10-12 GB.

## Bring your own engine

If you already run a local engine, the app finds it and lists it instead of installing a second one. It detects twelve of them: Ollama, LM Studio, Jan, GPT4All, KoboldCpp, llama.cpp, vLLM, LocalAI, text-generation-webui, TabbyAPI, Aphrodite and SGLang. It also ships its own LU Engine for people who have none. Cloud providers are optional and use your own keys: OpenAI, Anthropic, OpenRouter, Groq, Together, DeepSeek, Mistral, or any OpenAI compatible address you paste in.

## FAQ

**Is it really free and offline?**
Yes. AGPL-3.0, no account, no usage limits. In local mode chat, agent runs and image and video generation all happen on your machine, and after the model download they work without a connection. The app has no analytics kit and sends no crash reports. On its own it uses the network for two things: it checks GitHub Releases for updates shortly after start and at most every six hours after that, and it counts each press of the Cloud switch (which way, platform, app version, no identifier). While you are signed in to LU Cloud it also checks your account every five minutes. Settings, General, Privacy has the full list.

**What does "uncensored" mean?**
Abliterated models have the trained in refusal behaviour removed from the weights, so it is not a jailbreak that can be patched or break. They answer directly, without refusals. [Full guide](https://locallyuncensored.com/blog/abliterated-models-guide.html).

**What hardware do I need?**
Chat runs a 3B model on 8 GB of system RAM with no GPU at all, and an 8B model comfortably on a 6 GB card. Image generation starts at 6 to 8 GB of VRAM, and so does video on AnimateDiff Lightning or FramePack F1; the Wan and Hunyuan models want 12 GB or more. The model manager marks what fits before you download. Chat runs on NVIDIA, AMD and Intel cards through the Vulkan build of the LU Engine on Windows and Linux. Images and video run on NVIDIA, on AMD with ROCm on Linux (RX 6800 and newer, RX 7000, RX 9000) and, from 3.0.8, on Windows for RX 7000 and RX 9000.

**Can I run it on a Linux server, without a screen?**
LU is a desktop app with a window, so it needs a graphical session: a desktop on the server, or one you reach over VNC or RDP. There is no `--host` flag. For other machines on your network, Settings, Voice & Remote, Local API with "Reachable on the network" gives every running local model an OpenAI compatible address on port 8129 (it binds all interfaces, needs a token, and serves the models that are loaded in LU, Ollama or LM Studio). "Start with LU" (3.0.8) brings it up on every launch. The full chat and agent window from another device is the Remote tab with LAN, on port 11435. On a server without a Vulkan driver the LU Engine runs on the processor; install `mesa-vulkan-drivers` (Debian, Ubuntu, Fedora) or `vulkan-radeon` (Arch) for an AMD card, and the app says so when it happens.

**Can it replace ChatGPT or Claude?**
For most chat, writing and coding, yes, with a good 8B to 14B local model, and it stays private and unlimited. Frontier cloud models are still stronger on the hardest reasoning. You can add them with your own API keys, or use the Cloud switch.

**Does remote access leak data?**
Remote access is off until you start it, sits behind a six-digit passcode, and shows when a device is connected. On your own network the chat goes straight from phone to PC. Over the internet Cloudflare relays it: the traffic is encrypted to and from Cloudflare, not end to end, so Cloudflare could read it.

**What about macOS?**
The macOS row of the [Download](#download) table says whether the current release has a Mac build. On a Mac, chat runs on local models through the bundled server with Metal, and Create makes images and video on the Mac itself, without ComfyUI, so what this README says about ComfyUI, VRAM and LoRA folders describes Windows and Linux. On any Mac you can use LU Cloud in the browser at [lu-labs.ai](https://lu-labs.ai/?src=github&utm_source=github&utm_medium=readme), which runs chat, images and video on hosted GPUs.

## Roadmap

Updated 26 December 2026. Everything up to 3.1.9 has shipped; [Releases](https://github.com/PurpleDoubleD/locally-uncensored/releases) has the history.

**Just out: 3.1.9**

- Create shows every LU Cloud model the web shows
- Video and Animate Image keep the model you picked
- What a Create tab shows stands over the middle of the prompt window

**3.1.8**

- Everything from 3.1.7 on Windows, Linux and macOS
- HEIC photos from an iPhone work in the chat
- A long open thought no longer slows the window, and the folded thinking block shows its last lines
- Linux starts without a tray when the tray cannot be built
- An agent sandbox on Windows (Beta, off by default)
- Cmd+, or Ctrl+, opens the settings
- A declined link asks again

**3.1.7** (an Android package only; Windows, Linux and macOS get these changes with 3.1.8)

- The agent works on your whole computer, and the approval mode decides when it asks
- The prompt window shows the credits you have left on LU Cloud
- The main window no longer freezes on Windows after setup
- The character trainer keeps the NVIDIA card
- FLUX.2 Klein picks its own text model, so its pictures come out right ([#299](https://github.com/PurpleDoubleD/locally-uncensored/issues/299))

**3.1.6**

- Qwen 4 in the model list, plain and uncensored, and Qwen 4 models load
- Auto compact in LU Cloud goes through
- A chat model that runs partly on the graphics card says so, and gets no cloud offer
- Installing an image model on a Mac works again
- The card before an agent command shows everything the command runs

**3.1.5**

- Compaction in a long agent run no longer repeats until the run ends
- A request for research in a chat reaches the web tools
- A smaller, plainer card when LU asks before it changes something

**3.1.4**

- Two or three trained characters in one picture
- Long videos from scenes, and a guide track for Music on a Mac
- LU makes room on the graphics card by itself before a run
- Several computers on one model folder

**3.1.3**

- Scene to Video in Create
- Memory in long story chats, and a token limit per Agent run
- Agent mode turns on right away

**3.1.0**

- A rebuilt coding agent: review hunk by hunk, steer a running task, rewind files and chat
- Watchers: tasks the AI runs on a schedule, with a notification when they ran
- 3D in Create, on a Mac, on Windows and Linux through ComfyUI, and on LU Cloud
- One place for your characters in Create
- Web search that reads the pages and answers with sources
- Parakeet dictation and talking to your computer from the phone

**3.0.10**

- Lost chats from 3.0.8 and 3.0.9: a note at launch when the backup still holds them, and Restore chats from backup in Settings
- The Android app as an APK again, with the keyboard staying open in the Create prompt

**3.0.9**

- Liquid LFM3 for small machines: text, pictures and speech, with llama.cpp b11960 in the LU Engine
- Group chat with the full context you picked, one speaker redone at a time, and a speaking order
- Animate with an end image and reference pictures, reference pictures in Create
- Local videos up to 15 seconds that keep their colours, and a preview while one renders
- Style, concept and pose training (Beta)
- "Use this model" from Hugging Face, and a quant that fits your graphics card
- A status menu in the menu bar and tray, and a Linux AppImage that starts again

**Phone**

- Android: the APK is available now, Google Play follows
- iPhone: the app is in review at the App Store

**Soon**

- LU Sync: your chats, memory and characters on all your devices
- Partner program
- Complete remote access via the mobile app: Chat, Agent, Code and all of Create from your phone, running on your PC

**Later**

- Ideas from the community, for example a roleplay mode. Add yours in [Discussions](https://github.com/PurpleDoubleD/locally-uncensored/discussions/categories/ideas) or in #feature-requests on Discord

**Last**

- Our own model

## Tech stack

Tauri v2 with a Rust backend, React 19, TypeScript, Tailwind CSS 4, Vite 8, ComfyUI for images and video, faster-whisper for speech to text, Piper for reading answers aloud, and Pipecat with Whisper and Pocket TTS for Voice.

## Agent skills

Skills for coding agents that work on this repo live under [`skills/`](skills/) and are listed in [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json).

```bash
# Any agent that reads the .agents marketplace: add this repo, then install
# locally-uncensored@locally-uncensored

# Claude Code
claude plugin marketplace add PurpleDoubleD/locally-uncensored
claude plugin install locally-uncensored@locally-uncensored

# Codex
codex plugin marketplace add PurpleDoubleD/locally-uncensored
codex plugin add locally-uncensored@locally-uncensored
```

Or copy a file from `skills/*/SKILL.md` into your agent's skills directory.

## Community

Discord: **https://locallyuncensored.com/discord**, with help channels for chat, images, video and the coding agent. Bugs and ideas: [Issues](https://github.com/PurpleDoubleD/locally-uncensored/issues/new?template=bug_report.yml) and [Discussions](https://github.com/PurpleDoubleD/locally-uncensored/discussions).

## License

AGPL-3.0-only. See [LICENSE](LICENSE).

---

<div align="center">

**In local mode your data stays on your machine.**

[Website](https://locallyuncensored.com) · [Beginner guide](https://locallyuncensored.com/blog/how-to-run-ai-locally.html) · [Blog](https://locallyuncensored.com/blog/) · [Report a bug](https://github.com/PurpleDoubleD/locally-uncensored/issues/new?template=bug_report.yml) · [Request a feature](https://github.com/PurpleDoubleD/locally-uncensored/issues/new?template=feature_request.yml)

</div>
