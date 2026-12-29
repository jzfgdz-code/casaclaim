(function () {
    "use strict";

    // Port of CasaAuto's claim path (BetterDiscord) to a Vendetta-style mobile plugin (Bunny / Revenge).
    // UI bar, autotext and corrector are not ported. Claim logic is copied from CasaAuto 1.0.0.

    const DEFAULTS = {
        claimEnabled: true,
        claimLabels: "reclamar, claim, assumir, assumir ticket, pegar, pegar ticket, tomar, tomar ticket, atender, pick up, pick up ticket, claim ticket",
        claimPrefix: "",
        claimCategoryId: "",
        claimDelayMs: 0
    };
    const CLAIM_BLOCK_WORDS = ["cerrar", "liberar", "close", "release", "unclaim", "delete", "borrar", "cancelar", "cancel"];
    const CLAIM_SKIP_PHRASES = ["no reclamar", "no claim", "no reclamar por favor"];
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
    let unpatchGuard = null;
    const timers = new Set();
    const seen = new Set();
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
        for (const phrase of CLAIM_SKIP_PHRASES) {
            const wanted = normalize(phrase);
            for (const item of zones) {
                const text = normalize(item.text);
                const idx = text.indexOf(wanted);
                if (idx >= 0) return { reason: "frase:" + phrase, zone: item.zone };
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

    async function clickClaim({ messageId, channelId, guildId, applicationId, customId, messageFlags }) {
        if (!RestAPI?.post) {
            log.warn("RestAPI no encontrado; no se puede reclamar");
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
                return;
            }
            throw new Error(`HTTP ${response?.status}`);
        } catch (error) {
            const detail = String(error?.message ?? error?.body?.message ?? error).slice(0, 200);
            log.warn(`POST /interactions fallo en ${channelId}: ${detail}`);
            toast("CasaClaim: no se pudo reclamar el ticket");
        }
    }

    async function handleMessage(action) {
        if (!action || setting("claimEnabled") === false) return;

        let message = action.message;
        if (!message || !message.id) return;
        const channelId = action.channelId ?? message.channel_id ?? message.channelId;
        if (!channelId) return;

        if (!Array.isArray(message.components) || !message.components.length) {
            const stored = MessageStore?.getMessage?.(channelId, message.id);
            message = stored ?? message;
        }
        if (!Array.isArray(message.components) || !message.components.length) return;

        const key = `${channelId}:${message.id}`;
        if (seen.has(key)) return;

        const channel = ChannelStore?.getChannel?.(channelId);
        if (!channel) return;
        const labels = claimLabels();
        const button = labels.length ? collectButtons(message.components).find(c => isClaimButton(c, labels)) : null;
        if (!button) return;
        if (!isTicketChannel(channel)) return;

        const stored = MessageStore?.getMessage?.(channelId, message.id);
        const botId = message.author?.id ?? message.author_id ?? stored?.author?.id;
        const guildId = action.guildId ?? message.guild_id ?? message.guildId ?? channel.guild_id ?? channel.guildId;
        const skipReason = await shouldSkipTicket({ message, channel, guildId, botId });
        if (skipReason) {
            log.info(`skip ${channel.name}: ${skipReason.reason} (${skipReason.zone})`);
            return;
        }

        seen.add(key);
        if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);

        const customId = button.custom_id ?? button.customId;
        const applicationId = message.application_id ?? message.applicationId ?? botId;
        if (!applicationId) return;

        const delay = clampInt(setting("claimDelayMs"), 0, 15000, DEFAULTS.claimDelayMs);
        later(() => clickClaim({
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
        if (!mine) return;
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
        const { View, Text, Pressable } = ReactNative;
        const h = React.createElement;
        const on = setting("claimEnabled") !== false;
        return h(View, { style: { flexDirection: "row", justifyContent: "flex-end", paddingHorizontal: 12, paddingBottom: 4 } },
            h(Pressable, {
                onPress: toggleClaim,
                hitSlop: 8,
                style: { backgroundColor: on ? "#3ba55d" : "#ed4245", paddingHorizontal: 14, paddingVertical: 5, borderRadius: 14 }
            }, h(Text, { style: { color: "#ffffff", fontSize: 12, fontWeight: "700" } }, on ? "Claim: ON" : "Claim: OFF"))
        );
    }

    function patchChatInput() {
        // [component, bar goes after it?]. ChannelHeader first: bar sits right under the header, top of the chat.
        const targets = [["ChannelHeader", true], ["ChannelMessages", false]];
        for (const [name, barAfter] of targets) {
            try {
                const mod = findByName(name, false);
                if (!mod || typeof mod.default !== "function") {
                    log.warn(`${name} no encontrado o no es funcion`);
                    continue;
                }
                unpatchGuard = vendetta.patcher.after("default", mod, (args, ret) => {
                    const bar = React.createElement(ClaimBar, null);
                    return barAfter
                        ? React.createElement(React.Fragment, null, ret, bar)
                        : React.createElement(React.Fragment, null, bar, ret);
                });
                log.info(`boton parcheado en ${name}`);
                return;
            } catch (e) {
                unpatchGuard = null;
                log.warn(`no se pudo parchear ${name}`, e);
            }
        }
        log.warn("sin boton en el chat; usa el interruptor del plugin");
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

        const enabled = setting("claimEnabled") !== false;
        const toggle = Forms?.FormSwitchRow
            ? h(Forms.FormSwitchRow, { label: "Auto-claim activado", value: enabled, onValueChange: v => { storage.claimEnabled = !!v; } })
            : h(View, { style: { flexDirection: "row", justifyContent: "space-between", padding: 12 } },
                h(Text, { style: { color: "#888888" } }, "Auto-claim activado"),
                h(Switch, { value: enabled, onValueChange: v => { storage.claimEnabled = !!v; } }));

        return h(ScrollView, null,
            toggle,
            field("Etiquetas de boton (coma)", "claimLabels", DEFAULTS.claimLabels),
            field("Prefijo del canal", "claimPrefix", "ticket-"),
            field("IDs de categoria (coma)", "claimCategoryId", ""),
            field("Delay en ms (0-15000)", "claimDelayMs", "0")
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
            FluxDispatcher.subscribe("MESSAGE_CREATE", onMessage);
            FluxDispatcher.subscribe("MESSAGE_UPDATE", onMessage);
            patchChatInput();
        },
        onUnload() {
            run = null;
            try { unpatchGuard?.(); } catch (e) { /* gone */ }
            unpatchGuard = null;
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
