(function () {
    "use strict";

    // Port of CasaAuto's claim path (BetterDiscord) to a Vendetta-style mobile plugin (Bunny / Revenge).
    // UI bar, autotext and corrector are not ported. Claim logic is copied from CasaAuto 1.0.0.

    const DEFAULTS = {
        claimEnabled: true,
        claimLabels: "reclamar, claim, assumir, assumir ticket, pegar, pegar ticket, tomar, tomar ticket, atender, pick up, pick up ticket, claim ticket",
        claimPrefix: "",
        claimCategoryId: "",
        claimDelayMs: 0,
        embedFix: true,
        greetEnabled: true,
        greetText: "Hola {user}",
        followText: "En que te puedo ayudar?",
        greetGapMs: 1200,
        guidesEnabled: true,
        guideAutoOpen: true,
        guideChannelId: "1582177228270080052",
        skipPhrases: "no reclamar, no reclames, no reclamen, no reclamarlo, no lo reclames, no lo reclamen, no claim, no tomar, no atender, do not claim, dont claim, don t claim"
    };
    const CLAIM_BLOCK_WORDS = ["cerrar", "liberar", "close", "release", "unclaim", "delete", "borrar", "cancelar", "cancel"];
    const STAFF_ROLE_PATTERN = /(^| )(helper|helpers|staff|team|mod|mods|moderador|moderadora|moderadores|moderator|moderators|admin|admins|administrador|administradora|administradores|adminstradores|administrator|administrators|owner|owners|dueno|duena|duenos|duenas|soporte|support|manager|managers|coordinador|coordinadora|coordinadores|coord|supervisor|supervisora|supervisores|dev|devs|desarrollador|desarrolladora|desarrolladores|developer|developers|fundador|fundadora|fundadores|founder|founders|ceo|sysadmin|sys admin|jr mod|jr moderator|jr admin|jr helper|trial|encargado|encargada|encargados|responsable|responsables|ayudante|ayudantes|staff of the week)( |$)/;

    const MAX_SEEN = 500;

    const { findByProps, findByStoreName, findByName } = vendetta.metro;
    const { FluxDispatcher, React, ReactNative } = vendetta.metro.common;
    const { storage } = vendetta.plugin;
    const { useProxy } = vendetta.storage;
    const log = {
        info: (...a) => { try { vendetta.logger.log("[CasaClaim]", ...a); } catch (e) { /* no logger */ } },
        warn: (...a) => { try { vendetta.logger.warn("[CasaClaim]", ...a); } catch (e) { /* no logger */ } },
        error: (...a) => { try { vendetta.logger.error("[CasaClaim]", ...a); } catch (e) { /* no logger */ } }
    };

    function normalize(value) {
        return String(value ?? "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
    }
    function collectButtons(components, out = []) {
        if (!Array.isArray(components)) return out;
        for (const component of components) {
            if (!component || typeof component !== "object") continue;
            if (component.type === 2 && (component.custom_id || component.customId)) out.push(component);
            if (Array.isArray(component.components)) collectButtons(component.components, out);
        }
        return out;
    }
    function makeNonce() {
        let nonce = "";
        for (let i = 0; i < 19; i++) nonce += Math.floor(Math.random() * 10);
        return nonce;
    }
    function clampInt(value, min, max, fallback) {
        const n = Number.parseInt(String(value ?? "").replace(/[^\d-]/g, ""), 10);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    }

    function setting(key) {
        const stored = storage[key];
        return stored === undefined || stored === null ? DEFAULTS[key] : stored;
    }
    function claimLabels() {
        return String(setting("claimLabels") ?? "").split(",").map(normalize).filter(Boolean);
    }

    // Module handles. [source: Vendetta metro lookups | build: unverified on device | verified live: no]
    let ChannelStore = null;
    let MessageStore = null;
    let GuildStore = null;
    let GuildMemberStore = null;
    let UserStore = null;
    let RestAPI = null;
    let run = null;
    let unpatches = [];
    const patchReport = [];
    let floatingMounted = 0;
    const mountListeners = new Set();
    const notifyMount = () => { for (const fn of mountListeners) { try { fn(); } catch (e) { /* unmounted */ } } };
    // In-memory counters (reset on reload) plus a persisted ring of the last 25 claim decisions.
    // ---- Staff guides: read from a channel, suggest them in ticket chats, send on tap ----
    const ticketInfo = new Map();
    const panel = new Map();
    const guideListeners = new Set();
    const guideState = { loading: false, error: "", at: 0, progress: "" };
    let notifyPending = false;
    let SelectedChannelStore = null;
    let Clipboard = null;
    const STOP = new Set(("que los las una uno unos unas del con por para como pero mas muy sin sobre este esta esto estos estas ese esa eso hay han son fue ser era ver hola buenas buenos gracias favor tengo tiene tienen quiero puedo puede pueden necesito ayuda cuando donde porque tambien solo todo toda todos todas cada algo algun alguna nada ahora aqui alli estoy estan estaba hacer hace hizo dice dije desde hasta entre otro otra otros otras mismo misma mis tus sus nos les ticket tickets jugador jugadores staff servidor").split(" "));
    const stats = { events: 0, comps: 0, disabled: 0, scrubbed: 0, started: Date.now() };
    function diag(entry) {
        try {
            const list = Array.isArray(storage.diag) ? storage.diag.slice(-24) : [];
            list.push({ t: new Date().toISOString().slice(11, 19), ...entry });
            storage.diag = list;
        } catch (e) { /* storage unavailable */ }
    }
    const timers = new Set();
    const seen = new Set();
    const pending = new Set();
    const greeted = new Set();
    const G = typeof globalThis !== "undefined" ? globalThis : {};
    const guildCache = new Map();
    const memberCache = new Map();

    function getSessionId() {
        const candidates = [
            () => findByStoreName("AuthenticationStore")?.getSessionId?.(),
            () => findByStoreName("GatewayConnectionStore")?.getSessionId?.(),
            () => findByProps("getSessionId")?.getSessionId?.()
        ];
        for (const pick of candidates) {
            try {
                const id = pick();
                if (typeof id === "string" && id) return id;
            } catch (e) { /* store not loaded */ }
        }
        return "";
    }

    function later(fn, ms) {
        if (ms <= 0) {
            try { fn(); } catch (error) { log.error("tarea", error); }
            return;
        }
        const timer = setTimeout(() => {
            timers.delete(timer);
            try { fn(); } catch (error) { log.error("tarea", error); }
        }, ms);
        timers.add(timer);
    }

    function isTicketChannel(channel) {
        if (!channel) return false;
        const rawCategories = String(setting("claimCategoryId") ?? "");
        const categoryIds = rawCategories.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
        const parent = channel.parent_id ?? channel.parentId ?? "";
        if (categoryIds.length && !categoryIds.includes(String(parent))) return false;
        const prefix = String(setting("claimPrefix") ?? "").trim().toLowerCase();
        if (prefix && !String(channel.name ?? "").toLowerCase().startsWith(prefix)) return false;
        return true;
    }

    function isClaimButton(button, labels) {
        if (!button || button.type !== 2 || button.disabled || button.url) return false;
        const customId = button.custom_id ?? button.customId;
        if (typeof customId !== "string" || !customId) return false;

        const label = normalize(button.label ?? button.name ?? "");
        if (label) {
            if (CLAIM_BLOCK_WORDS.some(word => label.split(" ").includes(word))) return false;
            if (labels.includes(label)) return true;
            if (labels.some(entry => !entry.includes(" ") && label.split(" ").includes(entry))) return true;
        }

        if (/(unclaim|liberar|release|close|cerrar|delete|borrar|cancel)/i.test(customId)) return false;
        return /(^|[:_.\- ])(claim|reclamar|assumir|pegar|tomar)([:_.\- ]|$)/i.test(customId);
    }

    function collectTicketZones(message, channel) {
        const zones = [];
        const push = (zone, value) => {
            if (typeof value === "string" && value.trim()) zones.push({ zone, text: value });
        };
        push("content", message.content);
        push("channel-name", channel?.name);
        push("channel-topic", channel?.topic);
        const walkComponents = (list, prefix) => {
            if (!Array.isArray(list)) return;
            for (const comp of list) {
                if (!comp || typeof comp !== "object") continue;
                push(prefix + ":button-label", comp.label);
                if (Array.isArray(comp.components)) walkComponents(comp.components, prefix);
            }
        };
        walkComponents(message.components, "msg");
        for (const embed of Array.isArray(message.embeds) ? message.embeds : []) {
            if (!embed) continue;
            push("embed-title", embed.title);
            push("embed-description", embed.description);
            push("embed-footer", embed.footer?.text);
            push("embed-author", embed.author?.name);
            for (const field of Array.isArray(embed.fields) ? embed.fields : []) {
                // Mobile embeds may use rawName/rawValue instead of name/value.
                push("field:" + String(field?.name ?? field?.rawName ?? ""), field?.value ?? field?.rawValue);
            }
        }
        return zones;
    }

    function skipReasonForText(message, channel) {
        const zones = collectTicketZones(message, channel);
        const phrases = String(setting("skipPhrases") ?? DEFAULTS.skipPhrases).split(",").map(normalize).filter(Boolean);
        for (const wanted of phrases) {
            for (const item of zones) {
                const text = normalize(item.text);
                const idx = text.indexOf(wanted);
                if (idx >= 0) return { reason: "frase:" + wanted, zone: item.zone };
            }
        }
        for (const item of zones) {
            const zone = item.zone;
            const isUserField = zone.startsWith("field:") && /(descripcion|description|motivo|consulta|asunto|problema|contenido|mensaje|detalle|razon|reason|duda)/i.test(zone);
            if (!(zone === "channel-name" || zone === "content" || zone === "embed-title" || isUserField)) continue;
            const text = normalize(item.text);
            if (/(^| )dudas?( |$)/.test(text)) return { reason: "palabra:duda", zone };
        }
        return null;
    }

    function findTicketOpenerId(message, channel, botId) {
        const found = [];
        const roleIds = new Set((message.mention_roles ?? message.mentionRoles ?? []).map(String));
        const add = id => {
            const value = String(id ?? "");
            if (!value || value === String(botId ?? "")) return;
            if (roleIds.has(value)) return;
            if (!found.includes(value)) found.push(value);
        };
        const scan = value => {
            if (typeof value !== "string") return;
            for (const match of value.matchAll(/<@!?(\d+)>/g)) add(match[1]);
        };
        scan(message.content);
        scan(channel?.topic);
        if (Array.isArray(message.embeds)) {
            for (const e of message.embeds) {
                scan(`${e?.description ?? ""} ${e?.title ?? ""} ${e?.footer?.text ?? ""} ${(e?.fields ?? []).map(f => `${f?.name ?? f?.rawName ?? ""} ${f?.value ?? f?.rawValue ?? ""}`).join(" ")}`);
            }
        }
        for (const user of Array.isArray(message.mentions) ? message.mentions : []) {
            // Mobile may hold mentions as bare id strings.
            if (typeof user === "string") add(user);
            else if (!user?.bot) add(user?.id);
        }
        return found[0] ?? null;
    }

    function isStaffRole(role) {
        if (!role) return false;
        const name = normalize(role.name ?? "").replace(/[^a-z0-9]+/g, " ").trim();
        if (!name) return false;
        return STAFF_ROLE_PATTERN.test(name);
    }

    async function restGet(url) {
        if (!RestAPI?.get) return null;
        try {
            const res = await RestAPI.get({ url, timeout: 5000 });
            return res?.status === 200 ? (res.body ?? null) : null;
        } catch (e) {
            return null;
        }
    }

    async function resolveGuild(guildId) {
        if (!guildId) return null;
        const cached = guildCache.get(guildId);
        if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.guild;
        let guild = null;
        try { guild = GuildStore?.getGuild?.(guildId) ?? null; } catch (e) { /* store miss */ }
        if (!guild) guild = await restGet(`/guilds/${guildId}`);
        if (guild) guildCache.set(guildId, { at: Date.now(), guild });
        return guild;
    }

    async function resolveMember(guildId, userId) {
        if (!guildId || !userId) return null;
        const key = `${guildId}:${userId}`;
        const cached = memberCache.get(key);
        if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.member;
        let member = null;
        try { member = GuildMemberStore?.getMember?.(guildId, userId) ?? null; } catch (e) { /* store miss */ }
        if (!member) member = await restGet(`/guilds/${guildId}/members/${userId}`);
        if (member) memberCache.set(key, { at: Date.now(), member });
        return member;
    }

    async function isStaffOrOwner(guildId, userId) {
        if (!guildId || !userId) return false;
        try {
            const guild = await resolveGuild(guildId);
            if (guild?.roles && Object.prototype.hasOwnProperty.call(guild.roles, String(userId))) return false;
            if (guild?.owner_id && String(guild.owner_id) === String(userId)) return true;
            if (guild?.ownerId && String(guild.ownerId) === String(userId)) return true;
            const member = await resolveMember(guildId, userId);
            if (member?.user?.bot) return true;
            try { if (UserStore?.getUser?.(userId)?.bot) return true; } catch (e) { /* store miss */ }
            const roles = Array.isArray(member?.roles) ? member.roles : [];
            const roleTable = guild?.roles ?? {};
            for (const roleId of roles) {
                const role = roleTable?.[roleId];
                if (role && isStaffRole(role)) return true;
            }
        } catch (e) { /* if lookup fails, don't block the claim */ }
        return false;
    }

    async function shouldSkipTicket({ message, channel, guildId, botId }) {
        const textSkip = skipReasonForText(message, channel);
        if (textSkip) return textSkip;
        const openerId = findTicketOpenerId(message, channel, botId);
        if (openerId && await isStaffOrOwner(guildId, openerId)) {
            return { reason: `staff:${openerId}`, zone: "member-roles" };
        }
        return null;
    }

    function toast(text) {
        try { vendetta.ui.toasts.showToast(text); } catch (e) { /* toasts unavailable */ }
    }

    function sendMessage(channelId, content) {
        if (!RestAPI || typeof RestAPI.post !== "function") return Promise.resolve(false);
        try {
            return RestAPI.post({
                url: "/channels/" + channelId + "/messages",
                body: { content: content, nonce: makeNonce(), tts: false, flags: 0 },
                timeout: 5000,
                rejectWithError: true
            }).then(function (response) {
                return !!response && response.status === 200;
            }, function (error) {
                log.warn("no se pudo enviar mensaje en " + channelId + ": " + String((error && (error.message || (error.body && error.body.message))) || error).slice(0, 160));
                return false;
            });
        } catch (error) {
            log.warn("no se pudo enviar mensaje en " + channelId, error);
            return Promise.resolve(false);
        }
    }

    // After a successful claim: "Hola <@opener>", then the follow-up text a moment later.
    function runGreeting(channelId, openerId) {
        if (setting("greetEnabled") === false) return;
        if (!openerId) {
            diag({ k: "saludo-omitido", why: "no se encontro quien abrio el ticket", ch: channelId });
            return;
        }
        if (greeted.has(channelId)) {
            diag({ k: "saludo-omitido", why: "ya saludado en este canal", ch: channelId });
            return;
        }
        greeted.add(channelId);
        later(function () { greeted.delete(channelId); }, 600000);
        const greet = String(setting("greetText") || DEFAULTS.greetText).split("{user}").join("<@" + openerId + ">").trim();
        const follow = String(setting("followText") || DEFAULTS.followText).trim();
        const sendFollow = function () {
            if (!follow) return;
            const gap = clampInt(setting("greetGapMs"), 0, 15000, DEFAULTS.greetGapMs);
            later(function () {
                sendMessage(channelId, follow).then(function (ok) {
                    diag({ k: "seguimiento", ok: ok, ch: channelId });
                });
            }, gap);
        };
        if (!greet) { sendFollow(); return; }
        sendMessage(channelId, greet).then(function (ok) {
            diag({ k: "saludo", ok: ok, ch: channelId });
            if (ok) sendFollow();
        });
    }

    async function clickClaim({ messageId, channelId, guildId, applicationId, customId, messageFlags, openerId }) {
        if (!RestAPI?.post) {
            log.warn("RestAPI no encontrado; no se puede reclamar");
            diag({ k: "claim-fail", why: "sin RestAPI" });
            return;
        }
        const payload = {
            type: 3,
            nonce: makeNonce(),
            guild_id: guildId,
            channel_id: channelId,
            message_flags: Number(messageFlags) || 0,
            message_id: messageId,
            application_id: applicationId,
            session_id: getSessionId(),
            data: { component_type: 2, custom_id: customId }
        };
        try {
            const response = await RestAPI.post({
                url: "/interactions",
                body: payload,
                timeout: 5000,
                rejectWithError: true
            });
            if (response?.status === 204) {
                log.info(`Ticket reclamado en ${channelId} (${customId})`);
                diag({ k: "claim-ok", ch: channelId, status: 204 });
                runGreeting(channelId, openerId);
                return;
            }
            throw new Error(`HTTP ${response?.status}`);
        } catch (error) {
            const detail = String(error?.message ?? error?.body?.message ?? error).slice(0, 200);
            log.warn(`POST /interactions fallo en ${channelId}: ${detail}`);
            diag({ k: "claim-fail", ch: channelId, why: detail, sess: !!payload.session_id });
            toast("CasaClaim: no se pudo reclamar el ticket");
        }
    }

    async function handleMessage(action) {
        if (!action) return;
        stats.events++;
        if (setting("claimEnabled") === false) { stats.disabled++; return; }

        let message = action.message;
        if (!message || !message.id) return;
        const channelId = action.channelId ?? message.channel_id ?? message.channelId;
        if (!channelId) return;

        if (!Array.isArray(message.components) || !message.components.length) {
            const stored = MessageStore?.getMessage?.(channelId, message.id);
            message = stored ?? message;
        }
        if (!Array.isArray(message.components) || !message.components.length) return;
        stats.comps++;

        const key = `${channelId}:${message.id}`;
        if (seen.has(key)) return;

        const channel = ChannelStore?.getChannel?.(channelId);
        if (!channel) { diag({ k: "sin-canal", ch: channelId }); return; }
        const labels = claimLabels();
        const buttons = collectButtons(message.components);
        const button = labels.length ? buttons.find(c => isClaimButton(c, labels)) : null;
        const ticket = isTicketChannel(channel);
        diag({
            k: "msg",
            ch: channel.name ?? null,
            btn: buttons.map(b => `${b.label ?? "?"}|${String(b.custom_id ?? b.customId ?? "").slice(0, 24)}${b.disabled ? "|off" : ""}`),
            picked: button ? (button.label ?? "id") : null,
            ticket
        });
        if (!button) return;
        if (!ticket) return;
        if (!ticketInfo.has(channelId)) rememberTicket(channelId, message, channel, message.author && message.author.id ? message.author.id : (message.author_id ?? null));

        const stored = MessageStore?.getMessage?.(channelId, message.id);
        const botId = message.author?.id ?? message.author_id ?? stored?.author?.id;
        const guildId = action.guildId ?? message.guild_id ?? message.guildId ?? channel.guild_id ?? channel.guildId;
        // MESSAGE_CREATE and MESSAGE_UPDATE often arrive back to back for the same ticket message.
        // Without this guard both pass the seen-check before either reaches seen.add, and claim + greeting run twice.
        if (pending.has(key)) return;
        pending.add(key);
        let skipReason = null;
        try {
            skipReason = await shouldSkipTicket({ message, channel, guildId, botId });
        } catch (error) {
            log.warn("shouldSkipTicket fallo", error);
        }
        pending.delete(key);
        if (seen.has(key)) return;
        if (skipReason) {
            log.info(`skip ${channel.name}: ${skipReason.reason} (${skipReason.zone})`);
            diag({ k: "skip", ch: channel.name ?? null, why: skipReason.reason, zone: skipReason.zone });
            return;
        }

        seen.add(key);
        if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);

        const customId = button.custom_id ?? button.customId;
        const applicationId = message.application_id ?? message.applicationId ?? botId;
        if (!applicationId) { diag({ k: "sin-appid", ch: channel.name ?? null }); return; }

        const openerId = findTicketOpenerId(message, channel, botId);
        const delay = clampInt(setting("claimDelayMs"), 0, 15000, DEFAULTS.claimDelayMs);
        later(() => clickClaim({
            openerId,
            messageId: message.id,
            channelId,
            guildId,
            applicationId,
            customId,
            messageFlags: message.flags ?? 0
        }), delay);
    }

    function onMessage(action) {
        const mine = run;
        // Only the newest loaded instance acts, in case an older one is still subscribed after a reinstall.
        if (!mine || G.__casaClaimRun !== mine) return;
        if (action && ticketInfo.has(String(action.channelId ?? (action.message && action.message.channel_id) ?? "")) && !notifyPending) {
            notifyPending = true;
            later(function () { notifyPending = false; notifyGuides(); }, 600);
        }
        try { Promise.resolve(handleMessage(action)).catch(err => log.error("handleMessage", err)); }
        catch (error) { log.error("handleMessage", error); }
    }

    function toggleClaim() {
        const next = setting("claimEnabled") === false;
        storage.claimEnabled = next;
        toast(`Auto-claim ${next ? "activado" : "desactivado"}`);
        log.info(`claimEnabled=${next}`);
    }

    // Chat button. [components: ChannelHeader, ChannelMessages | source: /eval check on user's build 2026-12-29 | verified live: render not yet seen]
    function notifyGuides() {
        for (const fn of guideListeners) { try { fn(); } catch (e) { /* unmounted */ } }
    }

    function guideTextOf(message) {
        const parts = [];
        if (message && typeof message.content === "string" && message.content.trim()) parts.push(message.content.trim());
        const embeds = message && Array.isArray(message.embeds) ? message.embeds : [];
        for (const e of embeds) {
            if (!e) continue;
            if (e.title) parts.push(String(e.title));
            if (e.description) parts.push(String(e.description));
            for (const f of Array.isArray(e.fields) ? e.fields : []) {
                const n = (f && (f.name ?? f.rawName)) ?? "";
                const v = (f && (f.value ?? f.rawValue)) ?? "";
                if (n || v) parts.push(String(n) + "\n" + String(v));
            }
        }
        return parts.join("\n\n").trim().slice(0, 4000);
    }

    function guideTitleOf(text) {
        const lines = String(text).split("\n").map(l => l.trim()).filter(Boolean);
        const first = lines.length ? lines[0] : "Guia";
        const clean = first.replace(/^[#>*_\s-]+/, "").replace(/[*_`~]+/g, "").trim();
        return (clean || "Guia").slice(0, 70);
    }

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    async function restGetRetry(url) {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await RestAPI.get({ url, timeout: 10000, rejectWithError: true });
            } catch (error) {
                const status = error && error.status;
                const wait = status === 429 ? Math.min(8000, Math.ceil(((error.body && error.body.retry_after) || 1) * 1000) + 100) : 0;
                if (!wait || attempt === 2) throw error;
                await sleep(wait);
            }
        }
        return null;
    }

    async function fetchMessageGuides(id) {
        const out = [];
        let before = "";
        for (let page = 0; page < 5; page++) {
            const res = await restGetRetry("/channels/" + id + "/messages?limit=100" + (before ? "&before=" + before : ""));
            const list = res && Array.isArray(res.body) ? res.body : [];
            for (const m of list) {
                const text = guideTextOf(m);
                if (text) out.push({ id: String(m.id), title: guideTitleOf(text), text });
            }
            if (list.length < 100) break;
            before = list[list.length - 1].id;
        }
        return out.reverse();
    }

    // Every message of one forum post, oldest first (a long guide can span several messages).
    async function fetchThreadText(threadId, firstMessage) {
        const parts = [];
        let before = "";
        try {
            for (let page = 0; page < 3; page++) {
                const res = await restGetRetry("/channels/" + threadId + "/messages?limit=100" + (before ? "&before=" + before : ""));
                const list = res && Array.isArray(res.body) ? res.body : [];
                for (const m of list) {
                    const t = guideTextOf(m);
                    if (t) parts.push(t);
                }
                if (list.length < 100) break;
                before = list[list.length - 1].id;
            }
        } catch (error) {
            parts.length = 0;
        }
        if (!parts.length) {
            const t = firstMessage ? guideTextOf(firstMessage) : "";
            return t;
        }
        return parts.reverse().join("\n\n").slice(0, 20000);
    }

    async function fetchForumGuides(id) {
        const threads = [];
        const firstById = {};
        for (let page = 0; page < 4; page++) {
            const res = await restGetRetry("/channels/" + id + "/threads/search?sort_by=creation_time&sort_order=desc&limit=25&offset=" + (page * 25));
            const body = res && res.body ? res.body : null;
            if (!body) break;
            const found = Array.isArray(body.threads) ? body.threads : [];
            const firsts = Array.isArray(body.first_messages) ? body.first_messages : [];
            for (const m of firsts) { if (m) firstById[String(m.channel_id)] = m; }
            for (const t of found) threads.push(t);
            if (!body.has_more || !found.length) break;
        }
        const out = [];
        for (let i = 0; i < threads.length; i++) {
            const t = threads[i];
            guideState.progress = (i + 1) + "/" + threads.length;
            notifyGuides();
            const text = await fetchThreadText(t.id, firstById[String(t.id)]);
            if (text) out.push({ id: String(t.id), title: String(t.name || guideTitleOf(text)).slice(0, 70), text });
            if (i < threads.length - 1) await sleep(250);
        }
        return out;
    }

    async function loadGuides(force) {
        if (guideState.loading) return;
        const have = Array.isArray(storage.guides) ? storage.guides.length : 0;
        if (!force && have && Date.now() - (storage.guidesAt || 0) < 6 * 3600 * 1000) return;
        const id = String(setting("guideChannelId") || "").trim();
        if (!id) { guideState.error = "falta el ID del canal de guias"; notifyGuides(); return; }
        if (!RestAPI || typeof RestAPI.get !== "function") { guideState.error = "RestAPI no disponible"; notifyGuides(); return; }
        guideState.loading = true;
        guideState.error = "";
        notifyGuides();
        try {
            const ch = ChannelStore && ChannelStore.getChannel ? ChannelStore.getChannel(id) : null;
            const forum = !!ch && (ch.type === 15 || ch.type === 16);
            let list = [];
            if (forum) {
                list = await fetchForumGuides(id);
            } else {
                try {
                    list = await fetchMessageGuides(id);
                } catch (error) {
                    // A forum channel has no message list: fall back to its posts.
                    list = await fetchForumGuides(id);
                }
            }
            storage.guides = list.slice(0, 120);
            storage.guidesAt = Date.now();
            diag({ k: "guias", n: list.length, forum });
        } catch (error) {
            guideState.error = String((error && error.status) || "") + " " + String((error && ((error.body && error.body.message) || error.message)) || error).slice(0, 120);
            diag({ k: "guias-error", why: guideState.error });
        }
        guideState.loading = false;
        guideState.progress = "";
        guideState.at = Date.now();
        notifyGuides();
    }

    // ---- Local retrieval over the guides: chunks + TF-IDF on lightly stemmed Spanish words. No network, no AI service.
    const SUFFIXES = ["aciones", "iciones", "amiento", "imiento", "mente", "ciones", "adores", "cion", "adora", "ador", "ando", "iendo", "ados", "adas", "idos", "idas", "ado", "ada", "ido", "ida", "ar", "er", "ir", "es", "s"];

    function stemWord(w) {
        for (const suf of SUFFIXES) {
            const min = suf.length <= 2 ? 3 : 4;
            if (w.length - suf.length >= min && w.endsWith(suf)) return w.slice(0, w.length - suf.length);
        }
        return w;
    }

    function tokenStems(text) {
        return normalize(text).split(" ").filter(w => w.length >= 3 && !STOP.has(w)).map(stemWord).filter(w => w.length >= 3);
    }

    function splitLong(p) {
        const pieces = [];
        let cur = "";
        for (const line of String(p).split("\n")) {
            let l = line;
            while (l.length > 800) {
                if (cur) { pieces.push(cur); cur = ""; }
                pieces.push(l.slice(0, 800));
                l = l.slice(800);
            }
            if (cur && (cur + "\n" + l).length > 800) { pieces.push(cur); cur = l; }
            else cur = cur ? cur + "\n" + l : l;
        }
        if (cur) pieces.push(cur);
        return pieces;
    }

    function chunkGuide(text) {
        const paras = String(text).split("\n\n").map(p => p.trim()).filter(Boolean);
        const out = [];
        let cur = "";
        const flush = () => { if (cur.trim()) out.push(cur.trim()); cur = ""; };
        for (const p of paras) {
            for (const piece of (p.length > 900 ? splitLong(p) : [p])) {
                if (cur && (cur + "\n\n" + piece).length > 700) flush();
                cur = cur ? cur + "\n\n" + piece : piece;
                if (cur.length >= 400) flush();
            }
        }
        flush();
        return out.length ? out : [String(text).slice(0, 900)];
    }

    let guideIndex = null;
    let solveCache = { key: "", result: [] };

    function getIndex(guides) {
        const stamp = (storage.guidesAt || 0) + ":" + guides.length;
        if (guideIndex && guideIndex.stamp === stamp) return guideIndex;
        const chunks = [];
        const df = new Map();
        for (const g of guides) {
            if (normalize(g.title).indexOf("guias indice") === 0) continue;
            const titleStems = new Set(tokenStems(g.title));
            for (const text of chunkGuide(g.text)) {
                const tf = new Map();
                const terms = tokenStems(text);
                for (const t of terms) tf.set(t, (tf.get(t) || 0) + 1);
                for (const t of new Set(terms)) df.set(t, (df.get(t) || 0) + 1);
                chunks.push({ gid: g.id, title: g.title, text, tf, len: terms.length, titleStems });
            }
        }
        guideIndex = { stamp, chunks, df, N: chunks.length };
        solveCache = { key: "", result: [] };
        return guideIndex;
    }

    // Ranks guides against a ticket. Returns up to 3 { g, chunk, cov, label } with the best matching fragment of each guide.
    function solve(guides, queryText) {
        const key = (storage.guidesAt || 0) + "|" + guides.length + "|" + queryText;
        if (solveCache.key === key) return solveCache.result;
        const idx = getIndex(guides);
        const known = Array.from(new Set(tokenStems(queryText))).filter(t => idx.df.has(t));
        let result = [];
        if (known.length && idx.N) {
            const idf = t => Math.log(1 + idx.N / (1 + (idx.df.get(t) || 0)));
            let total = 0;
            for (const t of known) total += idf(t);
            const bestByGuide = new Map();
            for (const c of idx.chunks) {
                let score = 0;
                let matched = 0;
                let hits = 0;
                for (const t of known) {
                    const tfv = c.tf.get(t) || 0;
                    const inTitle = c.titleStems.has(t);
                    if (!tfv && !inTitle) continue;
                    hits++;
                    matched += idf(t);
                    score += idf(t) * ((tfv ? 1 + Math.log(tfv) : 0) + (inTitle ? 1.5 : 0));
                }
                if (!hits) continue;
                score = score / Math.pow(c.len + 10, 0.25);
                const cur = bestByGuide.get(c.gid);
                if (!cur || score > cur.score) bestByGuide.set(c.gid, { c, score, cov: matched / total, hits });
            }
            const ranked = Array.from(bestByGuide.values())
                .filter(x => x.cov >= 0.2 && (x.hits >= 2 || known.length === 1))
                .sort((x, y) => y.score - x.score)
                .slice(0, 3);
            result = ranked.map(x => {
                const g = guides.find(gg => gg.id === x.c.gid);
                return { g, chunk: x.c.text, cov: x.cov, label: x.cov >= 0.6 ? "alta" : (x.cov >= 0.35 ? "media" : "baja") };
            }).filter(x => x.g);
        }
        solveCache = { key, result };
        return result;
    }

    // Text of the ticket opener's recent messages, used as part of the query.
    function recentHumanText(chId, openerId) {
        try {
            const col = MessageStore && MessageStore.getMessages ? MessageStore.getMessages(chId) : null;
            let arr = [];
            if (col) arr = typeof col.toArray === "function" ? col.toArray() : (Array.isArray(col._array) ? col._array : (Array.isArray(col.array) ? col.array : []));
            const me = UserStore && UserStore.getCurrentUser ? UserStore.getCurrentUser() : null;
            const meId = me && me.id ? String(me.id) : "";
            const texts = [];
            for (const m of arr.slice(-25)) {
                if (!m || !m.author || m.author.bot) continue;
                if (meId && String(m.author.id) === meId) continue;
                if (openerId && String(m.author.id) !== String(openerId)) continue;
                if (typeof m.content === "string" && m.content.trim()) texts.push(m.content);
            }
            return texts.join(" ");
        } catch (e) {
            return "";
        }
    }

    function rememberTicket(channelId, message, channel, botId) {
        const zones = collectTicketZones(message, channel);
        const reason = zones
            .filter(z => z.zone === "content" || z.zone === "embed-title" || z.zone === "embed-description" || z.zone.indexOf("field:") === 0)
            .map(z => z.text)
            .join(" ");
        ticketInfo.set(channelId, { openerId: findTicketOpenerId(message, channel, botId), reason });
        panel.delete(channelId);
        if (ticketInfo.size > 100) ticketInfo.delete(ticketInfo.keys().next().value);
        notifyGuides();
    }

    function fillGuide(text, info) {
        const mention = info && info.openerId ? "<@" + info.openerId + ">" : "";
        return mention ? String(text).split("{user}").join(mention) : String(text);
    }

    function splitForDiscord(text, max) {
        const chunks = [];
        let cur = "";
        for (const para of String(text).split("\n\n")) {
            let piece = para;
            while (piece.length > max) {
                if (cur) { chunks.push(cur); cur = ""; }
                chunks.push(piece.slice(0, max));
                piece = piece.slice(max);
            }
            if (cur && (cur + "\n\n" + piece).length > max) { chunks.push(cur); cur = piece; }
            else cur = cur ? cur + "\n\n" + piece : piece;
        }
        if (cur) chunks.push(cur);
        return chunks.filter(c => c.trim());
    }

    function sendChunks(channelId, chunks, index, done) {
        if (index >= chunks.length) { done(true); return; }
        sendMessage(channelId, chunks[index]).then(function (ok) {
            if (!ok) { done(false); return; }
            later(function () { sendChunks(channelId, chunks, index + 1, done); }, 600);
        });
    }

    function ClaimBar() {
        useProxy(storage);
        const [, force] = React.useState(0);
        React.useEffect(() => {
            const fn = () => force(n => n + 1);
            mountListeners.add(fn);
            guideListeners.add(fn);
            return () => { mountListeners.delete(fn); guideListeners.delete(fn); };
        }, []);
        // Chat bar is the fallback: hidden while the floating overlay is mounted.
        if (floatingMounted > 0) return null;
        const { View, Text, Pressable, ScrollView, TextInput } = ReactNative;
        const h = React.createElement;
        const rerender = () => { try { force(n => n + 1); } catch (e) { /* unmounted */ } };
        const on = setting("claimEnabled") !== false;
        const pill = (key, label, bg, onPress) => h(Pressable, {
            key,
            onPress,
            hitSlop: 8,
            style: { backgroundColor: bg, paddingHorizontal: 14, paddingVertical: 5, borderRadius: 14, marginLeft: 6 }
        }, h(Text, { style: { color: "#ffffff", fontSize: 12, fontWeight: "700" } }, label));

        const pills = [pill("claim", on ? "Claim: ON" : "Claim: OFF", on ? "#3ba55d" : "#ed4245", toggleClaim)];
        let panelEl = null;

        if (setting("guidesEnabled") !== false) {
            const chId = String(SelectedChannelStore && SelectedChannelStore.getChannelId ? (SelectedChannelStore.getChannelId() || "") : "");
            const guides = Array.isArray(storage.guides) ? storage.guides : [];
            const info = ticketInfo.get(chId) || null;
            const sols = info && guides.length ? solve(guides, info.reason + " " + recentHumanText(chId, info.openerId)) : [];
            if (!panel.has(chId)) panel.set(chId, { open: !!info && setting("guideAutoOpen") !== false, sel: null, chunk: null, full: false, armed: false, q: "" });
            const st = panel.get(chId);
            pills.push(pill("guides", "Guias" + (sols.length ? " (" + sols.length + ")" : ""), "#5865f2", () => {
                st.open = !st.open;
                if (st.open && !guides.length && !guideState.loading) loadGuides(true);
                rerender();
            }));

            if (st.open) {
                const small = (key, label, bg, onPress) => h(Pressable, {
                    key, onPress, hitSlop: 6,
                    style: { backgroundColor: bg, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 10, marginLeft: 6 }
                }, h(Text, { style: { color: "#ffffff", fontSize: 12, fontWeight: "600" } }, label));
                const sel = st.sel ? guides.find(x => x.id === st.sel) : null;
                let body;

                if (sel) {
                    const showChunk = !!st.chunk && !st.full;
                    const text = fillGuide(showChunk ? st.chunk : sel.text, info);
                    const doSend = () => {
                        if (!st.armed) {
                            st.armed = true;
                            rerender();
                            later(() => { st.armed = false; rerender(); }, 4000);
                            return;
                        }
                        st.armed = false;
                        rerender();
                        sendChunks(chId, splitForDiscord(text, 1900), 0, ok => {
                            toast(ok ? "Texto enviado" : "No se pudo enviar el texto");
                            diag({ k: "guia-enviada", ok, ch: chId, id: sel.id, parte: showChunk ? "fragmento" : "completa" });
                        });
                    };
                    const doCopy = () => {
                        try { Clipboard.setString(text); toast("Texto copiado"); } catch (e) { toast("No se pudo copiar"); }
                    };
                    const actions = [small("back", "Volver", "#4e5058", () => { st.sel = null; st.chunk = null; st.full = false; st.armed = false; rerender(); })];
                    if (st.chunk) actions.push(small("toggle", st.full ? "Ver fragmento" : "Guia completa", "#4e5058", () => { st.full = !st.full; st.armed = false; rerender(); }));
                    if (Clipboard && typeof Clipboard.setString === "function") actions.push(small("copy", "Copiar", "#4e5058", doCopy));
                    actions.push(small("send", st.armed ? "Confirmar envio" : "Enviar", st.armed ? "#ed4245" : "#3ba55d", doSend));
                    body = h(View, null,
                        h(Text, { style: { color: "#ffffff", fontSize: 14, fontWeight: "700" } }, sel.title),
                        h(Text, { style: { color: "#949ba4", fontSize: 11, fontWeight: "700", marginVertical: 4 } }, showChunk ? "FRAGMENTO RELEVANTE" : "GUIA COMPLETA"),
                        h(ScrollView, { style: { maxHeight: 220 }, nestedScrollEnabled: true },
                            h(Text, { selectable: true, style: { color: "#dbdee1", fontSize: 13 } }, text)),
                        h(View, { style: { flexDirection: "row", justifyContent: "flex-end", marginTop: 8, flexWrap: "wrap" } }, actions)
                    );
                } else {
                    const q = normalize(st.q);
                    const match = g => !q || normalize(g.title + " " + g.text).indexOf(q) >= 0;
                    const solIds = new Set(sols.map(x => x.g.id));
                    const others = guides.filter(g => !solIds.has(g.id) && match(g));
                    const label = text => h(Text, { key: "l-" + text, style: { color: "#949ba4", fontSize: 11, fontWeight: "700", marginVertical: 4 } }, text);
                    const rowFor = g => h(Pressable, {
                        key: g.id,
                        onPress: () => { st.sel = g.id; st.chunk = null; st.full = true; st.armed = false; rerender(); },
                        style: { paddingVertical: 8, paddingHorizontal: 10, borderRadius: 8, backgroundColor: "#383a40", marginBottom: 4 }
                    }, h(Text, { style: { color: "#ffffff", fontSize: 13 } }, g.title));
                    const solRow = x => h(Pressable, {
                        key: "s-" + x.g.id,
                        onPress: () => { st.sel = x.g.id; st.chunk = x.chunk; st.full = false; st.armed = false; rerender(); },
                        style: { paddingVertical: 8, paddingHorizontal: 10, borderRadius: 8, backgroundColor: "#404eed", marginBottom: 4 }
                    },
                        h(Text, { style: { color: "#ffffff", fontSize: 13, fontWeight: "700" } }, x.g.title + "  (coincidencia " + x.label + ")"),
                        h(Text, { numberOfLines: 3, style: { color: "#e3e5e8", fontSize: 12, marginTop: 2 } }, x.chunk.replace(/\s+/g, " ").slice(0, 260)));
                    const items = [];
                    if (guideState.loading) items.push(label("Cargando guias" + (guideState.progress ? " (" + guideState.progress + ")" : "") + "..."));
                    if (guideState.error) items.push(h(Text, { key: "err", style: { color: "#f23f42", fontSize: 12, marginVertical: 4 } }, "Error: " + guideState.error));
                    if (!guides.length && !guideState.loading && !guideState.error) items.push(label("No hay guias cargadas. Pulsa Actualizar."));
                    if (info && guides.length) {
                        items.push(label("POSIBLES SOLUCIONES SEGUN EL TICKET"));
                        if (sols.length) for (const x of sols) items.push(solRow(x));
                        else items.push(h(Text, { key: "nosol", style: { color: "#b5bac1", fontSize: 12, marginBottom: 4 } }, "Sin coincidencia clara con las guias. Busca abajo."));
                    }
                    if (others.length) items.push(label(sols.length ? "TODAS LAS GUIAS" : "GUIAS"));
                    for (const g of others) items.push(rowFor(g));
                    body = h(View, null,
                        h(View, { style: { flexDirection: "row", alignItems: "center", marginBottom: 6 } },
                            h(TextInput, {
                                value: st.q,
                                onChangeText: t => { st.q = t; rerender(); },
                                placeholder: "Buscar guia",
                                placeholderTextColor: "#80848e",
                                style: { flex: 1, color: "#ffffff", fontSize: 13, backgroundColor: "#1e1f22", borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 }
                            }),
                            small("refresh", "Actualizar", "#4e5058", () => { loadGuides(true); }),
                            small("close", "Cerrar", "#4e5058", () => { st.open = false; rerender(); })
                        ),
                        h(ScrollView, { style: { maxHeight: 300 }, nestedScrollEnabled: true }, items)
                    );
                }
                panelEl = h(View, { style: { marginHorizontal: 12, marginBottom: 6, padding: 8, borderRadius: 12, backgroundColor: "#2b2d31" } }, body);
            }
        }

        return h(View, null,
            h(View, { style: { flexDirection: "row", justifyContent: "flex-end", paddingHorizontal: 12, paddingBottom: 4 } }, pills),
            panelEl
        );
    }

    // Floating draggable button, rendered at the app root so it shows outside chats too.
    // [component: AppContainer | source: /eval check on user's build 2026-12-29 | verified live: render not yet seen]
    const BTN_W = 104;
    const BTN_H = 30;
    const clamp01 = n => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);

    function FloatingClaim() {
        useProxy(storage);
        const { View, Text, PanResponder, Dimensions } = ReactNative;
        const h = React.createElement;
        const saved = storage.btnPos;
        const initial = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
            ? { x: clamp01(saved.x), y: clamp01(saved.y) }
            : { x: 0.62, y: 0.16 };
        React.useEffect(() => {
            floatingMounted++;
            notifyMount();
            return () => { floatingMounted--; notifyMount(); };
        }, []);
        const [pos, setPos] = React.useState(initial);
        const posRef = React.useRef(pos);
        const startRef = React.useRef(initial);
        const responder = React.useRef(PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderGrant: () => { startRef.current = { ...posRef.current }; },
            onPanResponderMove: (_, g) => {
                const { width, height } = Dimensions.get("window");
                const next = {
                    x: clamp01(startRef.current.x + g.dx / Math.max(1, width - BTN_W)),
                    y: clamp01(startRef.current.y + g.dy / Math.max(1, height - BTN_H))
                };
                posRef.current = next;
                setPos(next);
            },
            onPanResponderRelease: (_, g) => {
                if (Math.abs(g.dx) + Math.abs(g.dy) < 8) toggleClaim();
                else storage.btnPos = { ...posRef.current };
            },
            onPanResponderTerminate: () => { storage.btnPos = { ...posRef.current }; }
        })).current;

        const { width, height } = Dimensions.get("window");
        const on = setting("claimEnabled") !== false;
        return h(View, {
            ...responder.panHandlers,
            style: {
                position: "absolute",
                left: pos.x * Math.max(0, width - BTN_W),
                top: pos.y * Math.max(0, height - BTN_H),
                width: BTN_W,
                height: BTN_H,
                borderRadius: 15,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: on ? "#3ba55d" : "#ed4245",
                elevation: 24,
                zIndex: 9999
            }
        }, h(Text, { style: { color: "#ffffff", fontSize: 12, fontWeight: "700" } }, on ? "Claim: ON" : "Claim: OFF"));
    }

    // Embed fix: Discord's native chat renderer crashes on embeds of type "components" (EmbedType has no such element
    // in older app builds). Drop those embeds before the message reaches the stores. The link text stays in the message.
    // [error: "EmbedType does not contain element with name 'components'" | seen on user's build 2026-12-30 | fix verified live: no]
    const EMBED_EVENT = /MESSAGE|THREAD|FORUM|SEARCH|CHANNEL_PINS/;
    function scrubEmbeds(node, depth, guard) {
        if (!node || typeof node !== "object" || depth > 5 || guard.n++ > 6000) return;
        if (Array.isArray(node)) {
            for (const item of node) scrubEmbeds(item, depth + 1, guard);
            return;
        }
        if (Array.isArray(node.embeds) && node.embeds.some(e => e && e.type === "components")) {
            node.embeds = node.embeds.filter(e => !(e && e.type === "components"));
            stats.scrubbed++;
        }
        for (const key of Object.keys(node)) {
            const value = node[key];
            if (value && typeof value === "object") scrubEmbeds(value, depth + 1, guard);
        }
    }

    function patchEmbedFix() {
        try {
            if (!FluxDispatcher || typeof FluxDispatcher.dispatch !== "function") {
                patchReport.push("embedfix:no-dispatcher");
                return;
            }
            unpatches.push(vendetta.patcher.before("dispatch", FluxDispatcher, args => {
                try {
                    const payload = args?.[0];
                    if (setting("embedFix") === false || !payload || typeof payload.type !== "string") return;
                    if (!EMBED_EVENT.test(payload.type)) return;
                    scrubEmbeds(payload, 0, { n: 0 });
                } catch (e) { /* never block a dispatch */ }
            }));
            patchReport.push("embedfix:ok");
        } catch (e) {
            patchReport.push("embedfix:error");
            log.warn("no se pudo instalar embedFix", e);
        }
    }

    function patchOne(name, wrap) {
        try {
            const mod = findByName(name, false);
            if (!mod || typeof mod.default !== "function") {
                patchReport.push(`${name}:no-fn`);
                return false;
            }
            unpatches.push(vendetta.patcher.after("default", mod, (args, ret) => wrap(ret)));
            patchReport.push(`${name}:ok`);
            return true;
        } catch (e) {
            patchReport.push(`${name}:error`);
            log.warn(`no se pudo parchear ${name}`, e);
            return false;
        }
    }

    function patchChatInput() {
        // Overlay at the app root (all screens). Independent of the chat bar, which only shows while the overlay is not mounted.
        patchOne("AppContainer", ret => React.createElement(React.Fragment, null, ret, React.createElement(FloatingClaim, null)));
        // Chat bar: right under the header; if the header can't be patched, above the message list.
        const done = patchOne("ChannelHeader", ret => React.createElement(React.Fragment, null, ret, React.createElement(ClaimBar, null)));
        if (!done) patchOne("ChannelMessages", ret => React.createElement(React.Fragment, null, React.createElement(ClaimBar, null), ret));
        log.info(`parches: ${patchReport.join(" ")}`);
    }

    function Settings() {
        useProxy(storage);
        const { View, Text, TextInput, Switch, ScrollView, Pressable } = ReactNative;
        const h = React.createElement;
        const Forms = vendetta.ui?.components?.Forms;

        const field = (title, key, placeholder) => {
            const value = String(setting(key) ?? "");
            const onChange = text => { storage[key] = text; };
            if (Forms?.FormInput) {
                return h(Forms.FormInput, { key, title, value, placeholder, onChange });
            }
            return h(View, { key, style: { padding: 12 } },
                h(Text, { style: { color: "#888888", marginBottom: 4 } }, title),
                h(TextInput, { value, placeholder, onChangeText: onChange, style: { color: "#888888" } })
            );
        };

        const enabled = setting("claimEnabled") !== false;
        const toggle = Forms?.FormSwitchRow
            ? h(Forms.FormSwitchRow, { label: "Auto-claim activado", value: enabled, onValueChange: v => { storage.claimEnabled = !!v; } })
            : h(View, { style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                h(Text, { style: { color: "#888888" } }, "Auto-claim activado"),
                h(Switch, { value: enabled, onValueChange: v => { storage.claimEnabled = !!v; } }));

        const { Text: DText } = ReactNative;
        const mins = Math.round((Date.now() - stats.started) / 60000);
        const lines = (Array.isArray(storage.diag) ? storage.diag : []).slice(-25).reverse().map(e => JSON.stringify(e));
        const diagBlock = h(View, { style: { padding: 12 } },
            h(DText, { selectable: true, style: { color: "#888888", fontSize: 11 } },
                `CasaClaim v14\nDIAG desde hace ${mins} min | eventos: ${stats.events} | con botones: ${stats.comps} | con auto-claim apagado: ${stats.disabled} | embeds limpiados: ${stats.scrubbed}\nRestAPI: ${!!RestAPI} | sesion: ${!!getSessionId()} | guias: ${Array.isArray(storage.guides) ? storage.guides.length : 0}${guideState.error ? " ERROR " + guideState.error : ""}\nparches: ${patchReport.join(" ") || "ninguno"} | overlay montado: ${floatingMounted > 0}\n` + (lines.join("\n") || "(sin entradas)"))
        );

        const fixOn = setting("embedFix") !== false;
        const fixToggle = Forms?.FormSwitchRow
            ? h(Forms.FormSwitchRow, { label: "Arreglo de embeds (error EmbedType)", value: fixOn, onValueChange: v => { storage.embedFix = !!v; } })
            : h(View, { style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                h(Text, { style: { color: "#888888" } }, "Arreglo de embeds (error EmbedType)"),
                h(Switch, { value: fixOn, onValueChange: v => { storage.embedFix = !!v; } }));

        const sw = (label, key) => {
            const val = setting(key) !== false;
            return Forms?.FormSwitchRow
                ? h(Forms.FormSwitchRow, { key, label, value: val, onValueChange: v => { storage[key] = !!v; } })
                : h(View, { key, style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                    h(Text, { style: { color: "#888888" } }, label),
                    h(Switch, { value: val, onValueChange: v => { storage[key] = !!v; } }));
        };
        const greetOn = setting("greetEnabled") !== false;
        const greetToggle = Forms?.FormSwitchRow
            ? h(Forms.FormSwitchRow, { label: "Saludo al reclamar", value: greetOn, onValueChange: v => { storage.greetEnabled = !!v; } })
            : h(View, { style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                h(Text, { style: { color: "#888888" } }, "Saludo al reclamar"),
                h(Switch, { value: greetOn, onValueChange: v => { storage.greetEnabled = !!v; } }));

        return h(ScrollView, null,
            toggle,
            greetToggle,
            field("Saludo ({user} = quien abrio el ticket)", "greetText", DEFAULTS.greetText),
            field("Segundo mensaje", "followText", DEFAULTS.followText),
            field("Espera entre mensajes en ms (0-15000)", "greetGapMs", "1200"),
            field("Frases que bloquean el reclamo (coma)", "skipPhrases", DEFAULTS.skipPhrases),
            sw("Guias en el chat", "guidesEnabled"),
            sw("Abrir guias al detectar un ticket", "guideAutoOpen"),
            field("Canal de guias (ID)", "guideChannelId", DEFAULTS.guideChannelId),
            h(Pressable, { key: "refresh-guides", onPress: () => { loadGuides(true); }, style: { margin: 12, padding: 10, borderRadius: 10, backgroundColor: "#5865f2", alignItems: "center" } },
                h(Text, { style: { color: "#ffffff", fontWeight: "700" } }, "Actualizar guias ahora")),
            h(Text, { key: "guides-status", style: { color: "#888888", fontSize: 12, paddingHorizontal: 12 } },
                "Guias cargadas: " + (Array.isArray(storage.guides) ? storage.guides.length : 0) + (guideState.loading ? " (cargando " + guideState.progress + ")" : "") + (guideState.error ? " | error: " + guideState.error : "")),
            fixToggle,
            field("Etiquetas de boton (coma)", "claimLabels", DEFAULTS.claimLabels),
            field("Prefijo del canal", "claimPrefix", "ticket-"),
            field("IDs de categoria (coma)", "claimCategoryId", ""),
            field("Delay en ms (0-15000)", "claimDelayMs", "0"),
            diagBlock
        );
    }

    return {
        onLoad() {
            for (const key of Object.keys(DEFAULTS)) {
                if (storage[key] === undefined) storage[key] = DEFAULTS[key];
            }
            ChannelStore = findByStoreName("ChannelStore");
            MessageStore = findByStoreName("MessageStore");
            GuildStore = findByStoreName("GuildStore");
            GuildMemberStore = findByStoreName("GuildMemberStore");
            UserStore = findByStoreName("UserStore");
            SelectedChannelStore = findByStoreName("SelectedChannelStore");
            Clipboard = findByProps("setString", "getString") || (ReactNative && ReactNative.Clipboard) || null;
            RestAPI = findByProps("getAPIBaseURL", "get", "post");

            const missing = [
                ["ChannelStore", ChannelStore], ["MessageStore", MessageStore],
                ["RestAPI", RestAPI], ["FluxDispatcher", FluxDispatcher]
            ].filter(([, mod]) => !mod).map(([name]) => name);
            log.info(`start; session=${!!getSessionId()}; missing=${missing.join(",") || "none"}`);
            if (missing.length) {
                log.warn("modulos faltantes: el auto-reclamo queda desactivado");
                toast("CasaClaim: faltan modulos " + missing.join(", "));
                return;
            }

            run = {};
            G.__casaClaimRun = run;
            FluxDispatcher.subscribe("MESSAGE_CREATE", onMessage);
            FluxDispatcher.subscribe("MESSAGE_UPDATE", onMessage);
            patchEmbedFix();
            patchChatInput();
            later(function () { loadGuides(false); }, 4000);
        },
        onUnload() {
            if (G.__casaClaimRun === run) G.__casaClaimRun = null;
            run = null;
            ticketInfo.clear();
            panel.clear();
            guideListeners.clear();
            for (const un of unpatches) { try { un(); } catch (e) { /* gone */ } }
            unpatches = [];
            patchReport.length = 0;
            floatingMounted = 0;
            try { FluxDispatcher?.unsubscribe("MESSAGE_CREATE", onMessage); } catch (e) { /* gone */ }
            try { FluxDispatcher?.unsubscribe("MESSAGE_UPDATE", onMessage); } catch (e) { /* gone */ }
            for (const timer of timers) clearTimeout(timer);
            timers.clear();
            seen.clear();
            guildCache.clear();
            memberCache.clear();
        },
        settings: Settings
    };
})()
