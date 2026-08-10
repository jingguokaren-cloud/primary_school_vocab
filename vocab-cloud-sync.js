(function attachPrimaryVocabCloudStore(global) {
    "use strict";

    const COLLECTION_NAME = "primary_school_vocab_progress";
    const APP_ID = "primary-school-vocab";
    const USERNAME_KEY = "primary-school-vocab-last-username";
    const STORAGE_PREFIX = "primary-school-vocab-v1";
    const SYNC_DELAY_MS = 900;
    const RETRY_DELAY_MS = 12000;

    function clone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function emptyState() {
        return {
            favorites: [],
            completedLessons: {},
            currentBookId: null,
            updatedAt: 0
        };
    }

    function normalizeState(value) {
        const state = value && typeof value === "object" ? value : {};
        return {
            favorites: Array.isArray(state.favorites) ? state.favorites : [],
            completedLessons: state.completedLessons && typeof state.completedLessons === "object"
                ? state.completedLessons
                : {},
            currentBookId: typeof state.currentBookId === "string" ? state.currentBookId : null,
            updatedAt: Number(state.updatedAt) || 0
        };
    }

    function favoriteKey(item) {
        return `${item?.c || ""}\u0000${item?.w || ""}`;
    }

    function mergeFavorites(localFavorites, cloudFavorites) {
        const merged = new Map();
        [...(cloudFavorites || []), ...(localFavorites || [])].forEach((item) => {
            if (item && (item.c || item.w)) merged.set(favoriteKey(item), item);
        });
        return [...merged.values()];
    }

    function mergeCompletedLessons(localLessons, cloudLessons) {
        const merged = { ...(cloudLessons || {}) };
        Object.entries(localLessons || {}).forEach(([lessonId, timestamp]) => {
            merged[lessonId] = Math.max(Number(merged[lessonId]) || 0, Number(timestamp) || 0);
        });
        return merged;
    }

    function mergeStates(localValue, cloudValue) {
        const localState = normalizeState(localValue);
        const cloudState = normalizeState(cloudValue);
        const preferLocal = localState.updatedAt >= cloudState.updatedAt;
        return {
            favorites: mergeFavorites(localState.favorites, cloudState.favorites),
            completedLessons: mergeCompletedLessons(
                localState.completedLessons,
                cloudState.completedLessons
            ),
            currentBookId: (preferLocal ? localState.currentBookId : cloudState.currentBookId)
                || localState.currentBookId
                || cloudState.currentBookId
                || null,
            updatedAt: Math.max(Date.now(), localState.updatedAt, cloudState.updatedAt)
        };
    }

    function extractUser(response) {
        return response?.data?.user || response?.user || response?.data || null;
    }

    function extractSession(response) {
        return response?.data?.session || response?.session || response?.data || null;
    }

    function isNamedUser(user, session) {
        if (!user || !session || user.is_anonymous || user.isAnonymous) return false;
        const loginType = String(session.loginType || session.login_type || "").toUpperCase();
        return loginType !== "ANONYMOUS";
    }

    function userIdOf(user) {
        return user?.id || user?.uid || user?._id || "";
    }

    function usernameOf(user) {
        return user?.username
            || user?.user_metadata?.username
            || user?.metadata?.username
            || localStorage.getItem(USERNAME_KEY)
            || "学生";
    }

    function displayNameOf(user, username) {
        return user?.name
            || user?.nickname
            || user?.nickName
            || user?.user_metadata?.name
            || user?.user_metadata?.nickname
            || username
            || "学生";
    }

    function storageKeyFor(user) {
        const keyPart = String(userIdOf(user) || usernameOf(user))
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_.:-]/g, "-");
        return keyPart ? `${STORAGE_PREFIX}:${keyPart}` : "";
    }

    global.createPrimaryVocabCloudStore = function createPrimaryVocabCloudStore(options = {}) {
        const config = global.PRIMARY_VOCAB_CLOUDBASE_CONFIG;
        if (!global.cloudbase || !config) throw new Error("CloudBase 配置未加载");

        const app = global.cloudbase.init(config);
        const auth = typeof app.auth === "function" ? app.auth() : app.auth;
        const collection = app.database().collection(COLLECTION_NAME);
        const onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
        let currentUser = null;
        let currentUsername = "";
        let currentDisplayName = "";
        let currentStorageKey = "";
        let documentId = "";
        let syncTimer = null;
        let retryTimer = null;
        let syncing = false;
        let latestState = emptyState();
        let latestSummary = {};

        function identity() {
            return {
                userId: userIdOf(currentUser),
                username: currentUsername,
                displayName: currentDisplayName
            };
        }

        function setIdentity(user, username) {
            currentUser = user;
            currentUsername = username || usernameOf(user);
            currentDisplayName = displayNameOf(user, currentUsername);
            currentStorageKey = storageKeyFor(user);
            localStorage.setItem(USERNAME_KEY, currentUsername);
        }

        function readLocalState() {
            if (!currentStorageKey) return emptyState();
            try {
                return normalizeState(JSON.parse(localStorage.getItem(currentStorageKey) || "{}"));
            } catch (error) {
                return emptyState();
            }
        }

        function writeLocalState(state) {
            if (!currentStorageKey) return;
            localStorage.setItem(currentStorageKey, JSON.stringify(normalizeState(state)));
        }

        function cloudRecord(state, summary) {
            return {
                appId: APP_ID,
                studentName: currentDisplayName,
                loginName: currentUsername,
                userId: userIdOf(currentUser),
                state: clone(state),
                summary: clone(summary || {}),
                schemaVersion: 1,
                updatedAt: new Date().toISOString()
            };
        }

        async function findRecord() {
            const result = await collection.where({ appId: APP_ID }).limit(1).get();
            if (result?.code) throw new Error(result.message || result.code);
            return result?.data?.[0] || null;
        }

        async function writeCloudState(state, summary) {
            const payload = cloudRecord(state, summary);
            if (documentId) {
                const result = await collection.doc(documentId).update(payload);
                if (result?.code) throw new Error(result.message || result.code);
                return;
            }
            const result = await collection.add(payload);
            if (result?.code) throw new Error(result.message || result.code);
            documentId = result?.id || result?._id || "";
        }

        async function loadAndMerge() {
            onStatus(`${currentDisplayName} · 正在读取记录…`);
            const record = await findRecord();
            documentId = record?._id || "";
            latestState = mergeStates(readLocalState(), record?.state || {});
            writeLocalState(latestState);
            latestSummary = record?.summary || {};
            await writeCloudState(latestState, latestSummary);
            onStatus(`${currentDisplayName} · 云端记录已连接`);
            return { ...identity(), state: clone(latestState) };
        }

        function scheduleRetry() {
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => syncNow(), RETRY_DELAY_MS);
        }

        async function syncNow() {
            if (!currentUser || syncing) return;
            clearTimeout(syncTimer);
            clearTimeout(retryTimer);
            syncing = true;
            onStatus(`${currentDisplayName} · 正在同步…`);
            try {
                await writeCloudState(latestState, latestSummary);
                onStatus(`${currentDisplayName} · 已同步`);
            } catch (error) {
                onStatus("本机已保存 · 云同步待重试");
                scheduleRetry();
                console.error("生字本同步失败", error);
            } finally {
                syncing = false;
            }
        }

        function queueSave(state, summary) {
            if (!currentUser) return;
            latestState = normalizeState({ ...state, updatedAt: Date.now() });
            latestSummary = summary || {};
            writeLocalState(latestState);
            onStatus(`${currentDisplayName} · 待同步`);
            clearTimeout(syncTimer);
            syncTimer = setTimeout(() => syncNow(), SYNC_DELAY_MS);
        }

        async function login(username, password) {
            onStatus("正在登录 CloudBase…");
            const response = await auth.signInWithPassword({ username, password });
            if (response?.error) throw response.error;
            const user = extractUser(response);
            const session = extractSession(response);
            if (!isNamedUser(user, session)) throw new Error("未获得有效的学生登录状态");
            setIdentity(user, username);
            return loadAndMerge();
        }

        async function restore() {
            try {
                const sessionResponse = await auth.getSession();
                if (sessionResponse?.error) return null;
                const session = extractSession(sessionResponse);
                if (!session) return null;
                const userResponse = await auth.getUser();
                if (userResponse?.error) return null;
                const user = extractUser(userResponse);
                if (!isNamedUser(user, session)) return null;
                setIdentity(user, usernameOf(user));
                return await loadAndMerge();
            } catch (error) {
                onStatus("登录状态恢复失败，请重新登录");
                console.error("CloudBase 会话恢复失败", error);
                return null;
            }
        }

        async function logout() {
            await syncNow();
            const response = await auth.signOut();
            if (response?.error) throw response.error;
            currentUser = null;
            currentUsername = "";
            currentDisplayName = "";
            currentStorageKey = "";
            documentId = "";
            latestState = emptyState();
            latestSummary = {};
            onStatus("登录后进入生字本");
        }

        window.addEventListener("online", () => syncNow());
        window.addEventListener("beforeunload", () => {
            if (currentUser) syncNow();
        });

        return {
            login,
            restore,
            logout,
            queueSave,
            syncNow,
            getLastUsername: () => localStorage.getItem(USERNAME_KEY) || ""
        };
    };
})(window);
