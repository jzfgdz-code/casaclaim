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
        greetText: "Buenas! {user}",
        followText: "",
        greetGapMs: 1200,
        greetDelayMs: 2000,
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
    let SelectedChannelStore = null;
    const openers = new Map();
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

    const MAX_BUTTONS = 30;
    const MAX_TEXT = 2000;

    function autotextRules() {
        const stored = storage.autotext;
        return Array.isArray(stored) ? stored.filter(r => r && typeof r === "object").slice(0, MAX_BUTTONS) : [];
    }

    function activeRules() {
        return autotextRules().filter(r => r.enabled !== false && typeof r.text === "string" && r.text.trim().length > 0);
    }

    function ruleCaption(rule) {
        const label = String(rule.label || "").trim() || String(rule.text || "").replace(/\s+/g, " ").trim().slice(0, 18);
        const emoji = String(rule.emoji || "").trim();
        return emoji ? emoji + " " + label : label;
    }

    // Sends a saved text to the selected channel. Line breaks and Discord markdown are kept as typed; a literal "\n" becomes a newline.
    function sendAutoText(rule) {
        const channelId = SelectedChannelStore && SelectedChannelStore.getChannelId ? SelectedChannelStore.getChannelId() : null;
        if (!channelId) { toast("CasaClaim: no hay un canal seleccionado"); return; }
        let text = String(rule.text || "").split("\\n").join("\n").slice(0, MAX_TEXT);
        if (text.indexOf("{user}") >= 0) {
            const opener = openers.get(String(channelId));
            if (!opener) { toast("CasaClaim: no se sabe quien abrio este ticket ({user})"); return; }
            text = text.split("{user}").join("<@" + opener + ">");
        }
        if (!text.trim()) return;
        sendMessage(String(channelId), text).then(function (ok) {
            diag({ k: "autotexto", ok: ok, ch: String(channelId) });
            if (!ok) toast("CasaClaim: no se pudo enviar el mensaje");
        });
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
        const delay = clampInt(setting("greetDelayMs"), 0, 15000, DEFAULTS.greetDelayMs);
        later(function () {
            sendMessage(channelId, greet).then(function (ok) {
                diag({ k: "saludo", ok: ok, ch: channelId });
                if (ok) sendFollow();
            });
        }, delay);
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
                toast("CasaClaim: ticket reclamado");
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
        if (openerId) {
            openers.set(String(channelId), openerId);
            if (openers.size > 100) openers.delete(openers.keys().next().value);
        }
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
    function ClaimBar() {
        useProxy(storage);
        const [open, setOpen] = React.useState(false);
        const [, force] = React.useState(0);
        React.useEffect(() => {
            const fn = () => force(n => n + 1);
            mountListeners.add(fn);
            return () => { mountListeners.delete(fn); };
        }, []);
        // Chat bar is the fallback: hidden while the floating overlay is mounted.
        if (floatingMounted > 0) return null;
        const { View, Text, Pressable, Modal, ScrollView } = ReactNative;
        const h = React.createElement;
        const on = setting("claimEnabled") !== false;
        const rules = activeRules();
        const pill = (key, label, bg, onPress) => h(Pressable, {
            key,
            onPress,
            hitSlop: 8,
            style: { backgroundColor: bg, paddingHorizontal: 12, paddingVertical: 5, borderRadius: 14, marginLeft: 6 }
        }, h(Text, { style: { color: "#ffffff", fontSize: 12, fontWeight: "700" } }, label));
        const pills = [pill("claim", on ? "Claim: ON" : "Claim: OFF", on ? "#3ba55d" : "#ed4245", toggleClaim)];
        if (rules.length && Modal) pills.push(pill("textos", "Textos", "#5865f2", () => setOpen(true)));
        const kids = [h(View, { key: "pills", style: { flexDirection: "row", justifyContent: "flex-end", paddingHorizontal: 12, paddingBottom: 4 } }, pills)];
        if (Modal && rules.length) {
            // The texts live in a modal so the header layout is never touched.
            kids.push(h(Modal, { key: "modal", visible: open, transparent: true, animationType: "fade", onRequestClose: () => setOpen(false) },
                h(Pressable, { onPress: () => setOpen(false), style: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)", justifyContent: "flex-end" } },
                    h(Pressable, { onPress: () => {}, style: { backgroundColor: "#2b2d31", borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 12, maxHeight: "70%" } },
                        h(Text, { style: { color: "#949ba4", fontSize: 11, fontWeight: "700", marginBottom: 8 } }, "TEXTOS RAPIDOS (toca para enviar)"),
                        h(ScrollView, null,
                            h(View, { style: { flexDirection: "row", flexWrap: "wrap" } },
                                rules.map((rule, i) => h(Pressable, {
                                    key: "t" + i,
                                    onPress: () => { setOpen(false); sendAutoText(rule); },
                                    style: { backgroundColor: "#4e5058", paddingHorizontal: 14, paddingVertical: 9, borderRadius: 12, marginRight: 8, marginBottom: 8 }
                                }, h(Text, { style: { color: "#ffffff", fontSize: 14, fontWeight: "600" } }, ruleCaption(rule)))))),
                        h(Pressable, { onPress: () => setOpen(false), style: { alignSelf: "center", paddingVertical: 8, paddingHorizontal: 20 } },
                            h(Text, { style: { color: "#b5bac1", fontSize: 13 } }, "Cerrar"))))));
        }
        return h(View, { style: { flexShrink: 0, alignSelf: "flex-end" } }, kids);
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
        const { View, Text, TextInput, Switch, ScrollView } = ReactNative;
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

        const rulesList = autotextRules();
        const saveRules = next => { storage.autotext = next.slice(0, MAX_BUTTONS); };
        const updateRule = (i, patch) => saveRules(rulesList.map((r, j) => (j === i ? Object.assign({}, r, patch) : r)));
        const small = (key, label, bg, onPress) => h(ReactNative.Pressable, {
            key, onPress, hitSlop: 6,
            style: { backgroundColor: bg, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10, marginRight: 8 }
        }, h(Text, { style: { color: "#ffffff", fontSize: 12, fontWeight: "700" } }, label));
        const input = (key, value, placeholder, onChangeText, multiline) => h(TextInput, {
            key, value: String(value || ""), placeholder, placeholderTextColor: "#80848e", onChangeText, multiline: !!multiline,
            style: { color: "#dbdee1", backgroundColor: "#1e1f22", borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, marginBottom: 6, minHeight: multiline ? 90 : undefined, textAlignVertical: multiline ? "top" : "center" }
        });
        const autotextEditor = h(View, { key: "autotext", style: { padding: 12 } },
            h(Text, { style: { color: "#949ba4", fontSize: 12, fontWeight: "700", marginBottom: 6 } }, "BOTONES DE AUTOTEXTO (" + rulesList.length + "/" + MAX_BUTTONS + ")  |  {user} = quien abrio el ticket"),
            rulesList.map((rule, i) => h(View, { key: "r" + i, style: { backgroundColor: "#2b2d31", borderRadius: 10, padding: 10, marginBottom: 8 } },
                input("l", rule.label, "Nombre del boton", v => updateRule(i, { label: v })),
                input("e", rule.emoji, "Emoji (opcional)", v => updateRule(i, { emoji: v })),
                input("t", rule.text, "Texto (admite **negrita**, saltos de linea y {user})", v => updateRule(i, { text: v }), true),
                h(View, { style: { flexDirection: "row", alignItems: "center" } },
                    small("en", rule.enabled === false ? "Desactivado" : "Activo", rule.enabled === false ? "#4e5058" : "#3ba55d", () => updateRule(i, { enabled: rule.enabled === false })),
                    small("up", "Subir", "#4e5058", () => { if (i > 0) { const n = rulesList.slice(); const t = n[i - 1]; n[i - 1] = n[i]; n[i] = t; saveRules(n); } }),
                    small("del", "Borrar", "#ed4245", () => saveRules(rulesList.filter((r, j) => j !== i))))
            )),
            rulesList.length < MAX_BUTTONS ? small("add", "+ Anadir boton", "#5865f2", () => saveRules(rulesList.concat([{ label: "", text: "", emoji: "", enabled: true }]))) : null
        );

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
                `CasaClaim v21\nDIAG desde hace ${mins} min | eventos: ${stats.events} | con botones: ${stats.comps} | con auto-claim apagado: ${stats.disabled} | embeds limpiados: ${stats.scrubbed}\nRestAPI: ${!!RestAPI} | sesion: ${!!getSessionId()}\nparches: ${patchReport.join(" ") || "ninguno"} | overlay montado: ${floatingMounted > 0}\n` + (lines.join("\n") || "(sin entradas)"))
        );

        const fixOn = setting("embedFix") !== false;
        const fixToggle = Forms?.FormSwitchRow
            ? h(Forms.FormSwitchRow, { label: "Arreglo de embeds (error EmbedType)", value: fixOn, onValueChange: v => { storage.embedFix = !!v; } })
            : h(View, { style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                h(Text, { style: { color: "#888888" } }, "Arreglo de embeds (error EmbedType)"),
                h(Switch, { value: fixOn, onValueChange: v => { storage.embedFix = !!v; } }));

        const greetOn = setting("greetEnabled") !== false;
        const greetToggle = Forms?.FormSwitchRow
            ? h(Forms.FormSwitchRow, { label: "Saludo al reclamar", value: greetOn, onValueChange: v => { storage.greetEnabled = !!v; } })
            : h(View, { style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                h(Text, { style: { color: "#888888" } }, "Saludo al reclamar"),
                h(Switch, { value: greetOn, onValueChange: v => { storage.greetEnabled = !!v; } }));

        return h(ScrollView, null,
            toggle,
            greetToggle,
            autotextEditor,
            field("Saludo ({user} = quien abrio el ticket)", "greetText", DEFAULTS.greetText),
            field("Segundo mensaje (vacio = no enviar)", "followText", ""),
            field("Espera entre mensajes en ms (0-15000)", "greetGapMs", "1200"),
            field("Espera antes de saludar tras reclamar, ms (0-15000)", "greetDelayMs", "2000"),
            field("Frases que bloquean el reclamo (coma)", "skipPhrases", DEFAULTS.skipPhrases),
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
            if (storage.greetText === "Hola {user}") storage.greetText = DEFAULTS.greetText;
            if (storage.followText === "En que te puedo ayudar?") storage.followText = "";
            if (storage.autotext === undefined) {
                storage.autotext = [
                {
                    "label": "Boost",
                    "emoji": "",
                    "enabled": true,
                    "text": "Boostea el servidor y recibe:\n>  **1 Boost** ➜ Rango **TESLA**\n>  **2 Boosts** ➜ Rango **TOXICO**\n\n**Ten en cuenta:**\n- La recompensa dura **una semana**. Si tu boost sigue activo cuando termina, puedes renovarla."
                },
                {
                    "label": "Trade",
                    "emoji": "",
                    "enabled": true,
                    "text": "Para evitar estafas, necesito que me respondan lo siguiente:\n> - Los nicks de los participantes.\n> - La modalidad o modalidades.\n> - Lo que va a dar cada uno (especificar)."
                },
                {
                    "label": "Unregister",
                    "emoji": "",
                    "enabled": true,
                    "text": "Para poder procesar tu solicitud, necesitas cumplir con los siguientes requisitos:\n\n1. **Pruebas dentro del servidor:** Un mínimo de 3 fotos o videos tuyos jugando dentro del servidor, para verificar que eres el dueño de la cuenta.\n2. **ID de transacción:** La ID de transacción de una compra pasada realizada en el servidor.\n3. **Video del comprobante:** Un video tuyo entrando a tu Gmail donde se te vea refrescando la página y mostrando el comprobante de pago.\n\n> **Nota:** Todos estos requisitos son **OBLIGATORIOS**."
                },
                {
                    "label": "Unban",
                    "emoji": "",
                    "enabled": true,
                    "text": "Paso a paso para adquirir el unban:\n> 1. Ingresá a la tienda con el nick de **Addned**.\n> 2. Comprá el rango **Tesla** en **FANFBOX**.\n> 3. Enviá el **comprobante de pago** por este medio. Una vez validada la compra, **la administración realizará el unban**."
                },
                {
                    "label": "Derivación-Administracion",
                    "emoji": "",
                    "enabled": true,
                    "text": "Tu caso fue derivado al área de **administración**. Por favor, tené en cuenta lo siguiente:\n> - La resolución puede demorar algunos días, por lo que te pedimos paciencia.\n> - No es necesario que permanezcas conectado.\n> - Cualquier novedad será notificada por este medio.\n> - Evitá etiquetar al Staff."
                },
                {
                    "label": "Derivación-staff",
                    "emoji": "",
                    "enabled": true,
                    "text": "Tu ticket fue derivado. Por favor, tené en cuenta lo siguiente:\n> - No es necesario que permanezcas conectado.\n> - Cualquier novedad será notificada por este medio.\n> - Evitá etiquetar al Staff."
                },
                {
                    "label": "Apply-staff",
                    "emoji": "",
                    "enabled": true,
                    "text": "Para poder validar correctamente tu postulación, por favor enviame lo siguiente:\n> - El enlace de tu perfil de **NameMC**.\n> - Una captura en la que se vea que fuiste seleccionado o mencionado en el canal #postulaciones."
                }
            ];
            }
            SelectedChannelStore = findByStoreName("SelectedChannelStore");
            ChannelStore = findByStoreName("ChannelStore");
            MessageStore = findByStoreName("MessageStore");
            GuildStore = findByStoreName("GuildStore");
            GuildMemberStore = findByStoreName("GuildMemberStore");
            UserStore = findByStoreName("UserStore");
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
        },
        onUnload() {
            if (G.__casaClaimRun === run) G.__casaClaimRun = null;
            run = null;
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
