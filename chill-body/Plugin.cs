using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using BepInEx;
using BepInEx.Logging;
using HarmonyLib;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace ChillBody
{
    [BepInPlugin(Guid, "ChillBody", "1.7.1")]
    public class ChillBodyPlugin : BaseUnityPlugin
    {
        public const string Guid = "com.liao.chillbody";

        // 这个游戏会把 BepInEx 的宿主对象销毁掉，所以逻辑一律不碰 this，
        // 全部走静态状态 + 每次场景加载时新建的执行器。
        static ManualLogSource _log = BepInEx.Logging.Logger.CreateLogSource("ChillBody");

        public static void Say(string msg)
        {
            try { _log.LogInfo("[ChillBody] " + msg); } catch (Exception) { }
        }

        void Awake()
        {
            try { Application.runInBackground = true; } catch (Exception) { }
            Say("v1.7.1 已加载");
            try
            {
                SceneManager.sceneLoaded += Runner.OnSceneLoaded;
                Say("sceneLoaded 已注册（静态）");
            }
            catch (Exception e)
            {
                Say("注册失败: " + e.Message);
            }
        }
    }

    public class Runner : MonoBehaviour
    {
        struct Demo
        {
            public string Emotion;
            public int Id;
            public string StateName;   // Id < 0 时改按状态名播（枚举里没有的、但状态机里存在的）

            public Demo(string emotion, int id)
            {
                Emotion = emotion;
                Id = id;
                StateName = null;
            }

            public Demo(string emotion, string stateName)
            {
                Emotion = emotion;
                Id = -1;
                StateName = stateName;
            }
        }

        const int Port = 39540;

        // 全部按“状态背后真实挂的 clip”挑过，不是按枚举名猜的
        static readonly Demo[] Demos = new Demo[]
        {
            new Demo("Greeting",   5001),   // anim_wild_cheer                          挥手
            new Demo("Happy",      601),    // anim_break_movie_sub_laugh_loop          真笑
            new Demo("Fun",        1003),   // anim_story_subbase001_sub_fun            大笑
            new Demo("Agree",      1301),   // anim_story_base001_sub_thinking1_sub_agree
            new Demo("Understand", 12),     // anim_story_base001_sub_nod               点头
            new Demo("Confused",   13),     // anim_story_base001_sub_shakehead         摇头
            new Demo("Sad",        1002),   // anim_story_subbase001_sub_sad
            new Demo("Shy",        5),      // anim_story_base001_sub_shy_end           害羞
            new Demo("Angry",      1),      // anim_story_base001_sub_frustration1_loop 懊恼
            new Demo("Surprise",   6),      // anim_story_base001_sub_jump_loop         一跳
            new Demo("Think",      8),      // anim_story_base001_sub_thinking1_loop
            new Demo("Curious",    14),     // anim_story_base001_sub_lookpenguin_start 歪头看
            new Demo("Excited",    55),     // anim_wild_banzai                         万岁
            new Demo("Relaxed",    4),      // anim_story_base001_sub_dropshoulders_loop 松肩
            new Demo("Tired",      25),     // anim_wild_tired2_start
            new Demo("Sleepy",     "anim_break_sleep_sub_fall_start"), // 枚举里的 BreakBase005_Sleep 嵌在子状态机里，Play 进不去
            new Demo("Nervous",    3),      // anim_story_base001_sub_presshands_loop   绞手
            new Demo("Working",    251),    // anim_work_book_sub_keytype_loop          打字
            new Demo("Idle",       0),      // anim_story_base001_base
        };

        static Runner _active;
        static MonoBehaviour _service;
        static Animator _animator;
        static MonoBehaviour _useObj;

        static MethodInfo _byImmediately;
        static MethodInfo _byInteger;
        static MethodInfo _byTrigger;
        static MethodInfo _svcIsPossibleReaction;
        static MethodInfo _svcIsMoving;
        static MethodInfo _svcIsLeaveChair;

        static MethodInfo _uTidyChair;
        static MethodInfo _uTidyWindow;
        static MethodInfo _uTidyPen;
        static MethodInfo _uDeactivateAll;
        static MethodInfo _uDeactivateOthers;
        static MethodInfo _uGreetingWave;

        static Type _animEnum;
        static readonly Dictionary<int, string> _hashToName = new Dictionary<int, string>();

        static float _nextFind;
        static bool _ticked;
        static bool _serverStarted;
        static string _status = "searching";
        static string _lastEmotion = "";
        static int _lastId = -1;
        static string _lastState = "";
        static string _lastNote = "";

        // 待播队列：等她坐稳了再演，不硬插
        static int _pendingId = -1;
        static string _pendingLabel = "";
        static float _pendingDeadline;

        // 延后回读：调用当帧状态机还没切过去，立刻读会误报“不匹配”
        static float _verifyAt;
        static int _verifyId;
        static string _verifyLabel = "";
        static string _verifyExpect = "";

        // 热键测试
        static readonly int[] HotIds = { 5001, 601, 1003, 12, 13, 5 };
        static readonly string[] HotLabels = { "挥手", "笑", "大笑", "点头", "摇头", "害羞" };
        static int _cursor;
        static bool _panel = true;

        // 接管模式：拦住 CanMoveLocationTo，她就不会离椅去泡茶/冲咖啡/关窗，
        // 但坐在椅子上的小动作（看书、看电影、发呆）照旧。
        static Harmony _harmony;
        static bool _blockMove = true;

        // 待机保持：一直停在基础坐姿待机，小咪来动作就演，演完自动回待机。
        // 靠"冻结 AI + 播完按 clip 长度切回 Idle"实现。
        const int IdleId = 0;           // AnimationType.Base001 = anim_story_base001_base
        const string IdleState = "Base001";
        static bool _idleHold = true;
        static float _returnAt;
        // 回待机的淡入时长（秒）。可在线调，不用重启游戏。
        static float _idleFade = 1.3f;
        // 动作起始的淡入时长（秒）与开关，同样可在线调。
        // 默认关闭：CrossFade 用短名字进不去嵌在子状态机里的状态（比如害羞），
        // 会落到子状态机的默认状态里卡住。动作起始只能用游戏原生的硬切。
        static float _actFade = 0.25f;
        static bool _softStart = false;

        // 进场不是立刻硬切，而是等她真正可接管的那一刻再收拾干净
        static bool _settling;
        static float _settleDeadline;
        static float _idleWatchAt;
        static int _idleMiss;   // 连续几次没回到待机，第二次就改用硬切

        // AI 冻结：SetHeroineAIUse(false) 之后 UpdateHeroineAI 整段跳过，
        // 她不会自己走去关窗/冲咖啡，也就不会和我们的动作打架。
        static MonoBehaviour _ai;
        static MethodInfo _svcSetAIUse;
        static MethodInfo _svcResetTriggers;
        static MethodInfo _aiSeated;
        static bool _aiFrozen;
        static bool _userFrozen;    // 手动冻结，不自动解冻
        static float _thawAt;

        static readonly ConcurrentQueue<string> _inbox = new ConcurrentQueue<string>();

        float _selfNextFind;

        public static void OnSceneLoaded(Scene scene, LoadSceneMode mode)
        {
            ChillBodyPlugin.Say("场景: " + scene.name + "  mode=" + mode);
            _service = null;
            _animator = null;
            _useObj = null;
            _byImmediately = null;
            _byInteger = null;
            _byTrigger = null;
            _pendingId = -1;

            try
            {
                var go = new GameObject("ChillBodyRunner");
                var r = go.AddComponent<Runner>();
                _active = r;
                ChillBodyPlugin.Say("Runner 已创建 场景=" + go.scene.name);
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("创建 Runner 失败: " + e.Message);
            }

            StartServer();
        }

        static void StartServer()
        {
            if (_serverStarted) return;
            _serverStarted = true;
            var t = new Thread(ServeLoop);
            t.IsBackground = true;
            t.Start();
        }

        static void ServeLoop()
        {
            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, Port);
                listener.Start();
                ChillBodyPlugin.Say("HTTP 已监听 http://127.0.0.1:" + Port + "/say?emotion=Happy");
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("HTTP 启动失败: " + e.Message);
                return;
            }

            while (true)
            {
                try
                {
                    using (var client = listener.AcceptTcpClient())
                    using (var stream = client.GetStream())
                    {
                        var buf = new byte[4096];
                        int n = stream.Read(buf, 0, buf.Length);
                        string req = n > 0 ? Encoding.ASCII.GetString(buf, 0, n) : "";
                        string firstLine = req.Split('\n')[0];

                        string path = "", query = "";
                        var parts = firstLine.Split(' ');
                        if (parts.Length >= 2)
                        {
                            string target = parts[1];
                            int q = target.IndexOf('?');
                            path = q >= 0 ? target.Substring(0, q) : target;
                            query = q >= 0 ? target.Substring(q + 1) : "";
                        }

                        string body;
                        if (path.EndsWith("/ping"))
                        {
                            body = "{\"ok\":true,\"connected\":" + (_service != null ? "true" : "false") +
                                   ",\"status\":\"" + Esc(_status) + "\",\"state\":\"" + Esc(_lastState) +
                                   "\",\"frozen\":" + (_aiFrozen ? "true" : "false") +
                                   ",\"userFrozen\":" + (_userFrozen ? "true" : "false") +
                                   ",\"blockMove\":" + (_blockMove ? "true" : "false") +
                                   ",\"idleHold\":" + (_idleHold ? "true" : "false") +
                                   ",\"fade\":" + _idleFade.ToString("F2") +
                                   ",\"actFade\":" + _actFade.ToString("F2") +
                                   ",\"softStart\":" + (_softStart ? "true" : "false") +
                                   ",\"pending\":" + (_pendingId >= 0 ? "\"" + Esc(_pendingLabel) + "\"" : "null") + "}";
                        }
                        else if (path.EndsWith("/dump"))
                        {
                            body = DumpEnum();
                        }
                        else if (path.EndsWith("/anim"))
                        {
                            body = DescribeAnimator();
                        }
                        else if (path.EndsWith("/tidy"))
                        {
                            body = DoTidy();
                        }
                        else if (path.EndsWith("/drop"))
                        {
                            body = DoDrop();
                        }
                        else if (path.EndsWith("/wave"))
                        {
                            body = DoWave();
                        }
                        else if (path.EndsWith("/freeze"))
                        {
                            _inbox.Enqueue("sys:freeze");
                            body = "{\"ok\":true,\"queued\":\"freeze\"}";
                        }
                        else if (path.EndsWith("/unfreeze"))
                        {
                            _inbox.Enqueue("sys:unfreeze");
                            body = "{\"ok\":true,\"queued\":\"unfreeze\"}";
                        }
                        else if (path.EndsWith("/seat"))
                        {
                            _inbox.Enqueue("sys:seat");
                            body = "{\"ok\":true,\"queued\":\"seat\"}";
                        }
                        else if (path.EndsWith("/blockmove"))
                        {
                            bool on = GetParam(query, "on") != "0";
                            _blockMove = on;
                            body = "{\"ok\":true,\"blockMove\":" + (on ? "true" : "false") + "}";
                        }
                        else if (path.EndsWith("/idle"))
                        {
                            bool on = GetParam(query, "on") != "0";
                            _inbox.Enqueue(on ? "sys:idle-on" : "sys:idle-off");
                            body = "{\"ok\":true,\"idleHold\":" + (on ? "true" : "false") + "}";
                        }
                        else if (path.EndsWith("/clean"))
                        {
                            _inbox.Enqueue("sys:clean");
                            body = "{\"ok\":true,\"queued\":\"clean\"}";
                        }
                        else if (path.EndsWith("/fade"))
                        {
                            float sec;
                            if (float.TryParse(GetParam(query, "sec"), out sec) && sec > 0f)
                            {
                                if (sec < 0.05f) sec = 0.05f;
                                if (sec > 2f) sec = 2f;
                                _idleFade = sec;
                            }
                            body = "{\"ok\":true,\"fade\":" + _idleFade.ToString("F2") + "}";
                        }
                        else if (path.EndsWith("/obj"))
                        {
                            body = DescribeObjects();
                        }
                        else if (path.EndsWith("/actfade"))
                        {
                            float sec;
                            if (float.TryParse(GetParam(query, "sec"), out sec) && sec > 0f)
                            {
                                if (sec < 0.02f) sec = 0.02f;
                                if (sec > 1.5f) sec = 1.5f;
                                _actFade = sec;
                            }
                            string on = GetParam(query, "on");
                            if (on == "0") _softStart = false;
                            else if (on == "1") _softStart = true;
                            body = "{\"ok\":true,\"actFade\":" + _actFade.ToString("F2") +
                                   ",\"softStart\":" + (_softStart ? "true" : "false") + "}";
                        }
                        else
                        {
                            string emotion = GetParam(query, "emotion");
                            string idStr = GetParam(query, "id");
                            string rawName = GetParam(query, "name");
                            bool now = GetParam(query, "now") == "1";
                            bool drop = GetParam(query, "queue") == "0";
                            string suffix = (now ? "|now" : "") + (drop ? "|drop" : "");
                            if (!string.IsNullOrEmpty(rawName))
                            {
                                _inbox.Enqueue("name:" + rawName + suffix);
                                body = "{\"ok\":true,\"queued\":\"" + Esc(rawName) + "\"}";
                            }
                            else if (!string.IsNullOrEmpty(emotion) || !string.IsNullOrEmpty(idStr))
                            {
                                _inbox.Enqueue((!string.IsNullOrEmpty(idStr) ? "id:" + idStr : emotion) + suffix);
                                body = "{\"ok\":true,\"queued\":\"" + Esc(!string.IsNullOrEmpty(idStr) ? idStr : emotion) + "\"}";
                            }
                            else
                            {
                                body = "{\"ok\":false,\"error\":\"need emotion, id, name, or /tidy|/drop|/wave\"}";
                            }
                        }

                        var bytes = Encoding.UTF8.GetBytes(body);
                        var head = "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n" +
                                   "Content-Length: " + bytes.Length + "\r\nConnection: close\r\n\r\n";
                        var hb = Encoding.ASCII.GetBytes(head);
                        stream.Write(hb, 0, hb.Length);
                        stream.Write(bytes, 0, bytes.Length);
                        stream.Flush();
                    }
                }
                catch (Exception) { }
            }
        }

        static string Esc(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        static string GetParam(string query, string key)
        {
            if (string.IsNullOrEmpty(query)) return "";
            foreach (var kv in query.Split('&'))
            {
                int eq = kv.IndexOf('=');
                if (eq <= 0) continue;
                if (string.Equals(kv.Substring(0, eq), key, StringComparison.OrdinalIgnoreCase))
                {
                    try { return Uri.UnescapeDataString(kv.Substring(eq + 1)); }
                    catch (Exception) { return kv.Substring(eq + 1); }
                }
            }
            return "";
        }

        static string DumpEnum()
        {
            if (_animEnum == null) return "{\"error\":\"no enum\"}";
            var sb = new StringBuilder();
            sb.Append("{\"type\":\"").Append(_animEnum.FullName).Append("\",\"values\":[");
            var names = Enum.GetNames(_animEnum);
            var vals = Enum.GetValues(_animEnum);
            for (int i = 0; i < names.Length; i++)
            {
                if (i > 0) sb.Append(",");
                sb.Append("{\"name\":\"").Append(names[i]).Append("\",\"value\":")
                  .Append(Convert.ToInt64(vals.GetValue(i))).Append("}");
            }
            sb.Append("]}");
            return sb.ToString();
        }

        static string DescribeAnimator()
        {
            var sb = new StringBuilder();
            sb.Append("{\"ok\":true");
            sb.Append(",\"service\":").Append(_service != null ? "true" : "false");
            sb.Append(",\"animator\":").Append(_animator != null ? "true" : "false");
            sb.Append(",\"useObject\":").Append(_useObj != null ? "true" : "false");
            sb.Append(",\"stateName\":\"").Append(Esc(ReadStateName() ?? "")).Append("\"");
            sb.Append(",\"lastNote\":\"").Append(Esc(_lastNote)).Append("\"");
            if (_animator != null)
            {
                try
                {
                    var si = _animator.GetCurrentAnimatorStateInfo(0);
                    sb.Append(",\"stateHash\":").Append(si.shortNameHash);
                    sb.Append(",\"normalizedTime\":").Append(si.normalizedTime.ToString("F3"));
                    sb.Append(",\"layerCount\":").Append(_animator.layerCount);
                }
                catch (Exception e) { sb.Append(",\"stateError\":\"").Append(Esc(e.Message)).Append("\""); }
            }
            sb.Append(",\"canReact\":").Append(CanReact() ? "true" : "false");
            sb.Append(",\"isMoving\":").Append(CallBool(_svcIsMoving) ? "true" : "false");
            sb.Append(",\"isLeaveChair\":").Append(CallBool(_svcIsLeaveChair) ? "true" : "false");
            sb.Append("}");
            return sb.ToString();
        }

        // 读一个手持/桌面物件的激活状态，用于诊断杯子到底还在不在手上
        static string ObjState(string fieldName)
        {
            if (_useObj == null) return "noctrl";
            try
            {
                var f = _useObj.GetType().GetField(fieldName,
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
                if (f == null) return "missing";
                object v = f.GetValue(_useObj);
                if (v == null) return "null";
                var go = v as GameObject;
                if (go != null) return go.activeSelf ? "active" : "off";
                var mb = v as MonoBehaviour;
                if (mb != null) return mb.gameObject.activeSelf ? "active" : "off";
                return v.GetType().Name;
            }
            catch (Exception) { return "err"; }
        }

        static string DescribeObjects()
        {
            var sb = new StringBuilder();
            sb.Append("{\"ok\":true");
            string[] names = new string[] { "_handCop", "_roomCop", "_coffeeMakerCop", "_stairsCup",
                                            "_handPen", "_handNote", "_cupcake", "_cookie", "_bread" };
            for (int i = 0; i < names.Length; i++)
            {
                sb.Append(",\"").Append(names[i]).Append("\":\"").Append(Esc(ObjState(names[i]))).Append("\"");
            }
            sb.Append("}");
            return sb.ToString();
        }

        static bool CallBool(MethodInfo mi)        {
            if (mi == null || _service == null) return false;
            try { return (bool)mi.Invoke(_service, null); }
            catch (Exception) { return false; }
        }

        // 游戏自己认为"现在能不能对她做反应"。不看我们自己的冻结标志。
        static bool CanReactRaw()
        {
            if (_service == null) return false;
            if (CallBool(_svcIsMoving)) return false;
            if (CallBool(_svcIsLeaveChair)) return false;
            if (_svcIsPossibleReaction != null && !CallBool(_svcIsPossibleReaction)) return false;

            string st = ReadStateName();
            if (st != null)
            {
                // anim_wild* 是真正在走路的 clip，任何时候都不插
                if (st.StartsWith("anim_wild", StringComparison.Ordinal) ||
                    st.StartsWith("Stairs", StringComparison.Ordinal) ||
                    st.StartsWith("Bed", StringComparison.Ordinal) ||
                    st.StartsWith("GameStart", StringComparison.Ordinal) ||
                    st.StartsWith("Event_", StringComparison.Ordinal))
                    return false;
                // 接管模式下她不可能离椅，Wild001_* 只可能是我们自己塞进去的动作
                // （比如万岁跳），这时不能拦，否则播完一个就把自己锁住了
                if (!_blockMove && st.StartsWith("Wild", StringComparison.Ordinal)) return false;
            }
            return true;
        }

        // 她是不是正坐在椅子上、可以做点击反应
        static bool CanReact()
        {
            if (_service == null) return false;
            // 我们自己冻的，随时可以插动作
            if (_aiFrozen) return true;
            return CanReactRaw();
        }

        void Update()
        {
            if (_active != this) return;

            if (!_ticked)
            {
                _ticked = true;
                ChillBodyPlugin.Say("帧循环已进（Runner 第 1 帧）");
            }

            string emo;
            while (_inbox.TryDequeue(out emo)) HandleRequest(emo);

            if (_service == null)
            {
                if (Time.unscaledTime >= _selfNextFind)
                {
                    _selfNextFind = Time.unscaledTime + 2f;
                    FindService();
                }
                return;
            }

            HandleHotkeys();

            // 延后回读：等状态机切过去了再核对，避免误报
            if (_verifyAt > 0f && Time.unscaledTime >= _verifyAt)
            {
                _verifyAt = 0f;
                string actual = ReadStateName() ?? "?";
                _lastState = actual;
                bool ok = !string.IsNullOrEmpty(_verifyExpect) && _verifyExpect == actual;
                _lastNote = "播放 " + _verifyLabel + " id:" + _verifyId + " -> " + actual + (ok ? "  OK" : "  不匹配");
                ChillBodyPlugin.Say(_lastNote + "  (期望 " + (_verifyExpect ?? "?") + ")");

                // 保险：柔和起始落错了地方（落进子状态机、或者根本没切过去），
                // 立刻用硬切补救一次，绝不把人卡在错误状态里。
                if (!ok && _softStart && _byImmediately != null && _verifyId != IdleId)
                {
                    try
                    {
                        _byImmediately.Invoke(_service, new object[] { _verifyId, true });
                        ChillBodyPlugin.Say("柔和起始落空，已回退硬切 id:" + _verifyId);
                        _lastNote = "回退硬切 " + _verifyLabel;
                    }
                    catch (Exception) { }
                }

                // 待机保持：按这一条 clip 的真实长度决定什么时候回待机，
                // 循环动作（笑、绞手那种）靠它切回来，否则会一直循环下去。
                if (_idleHold && _verifyId != IdleId)
                {
                    float len = 2f;
                    try
                    {
                        var si = _animator.GetCurrentAnimatorStateInfo(0);
                        if (si.length > 0.05f) len = si.length;
                    }
                    catch (Exception) { }
                    if (len < 1.2f) len = 1.2f;
                    if (len > 8f) len = 8f;
                    _returnAt = Time.unscaledTime + len + 0.15f;
                }
            }

            // 待机保持：动作演完，平滑回基础坐姿
            if (_idleHold && _returnAt > 0f && Time.unscaledTime >= _returnAt)
            {
                _returnAt = 0f;
                CrossFadeIdle();
                _idleWatchAt = Time.unscaledTime + 1.2f;
                _lastState = IdleState;
                _lastNote = "演完，回到待机";
                ChillBodyPlugin.Say(_lastNote);
            }

            // 等她可接管的那一刻再进待机；等不到就超时强上
            if (_idleHold && _settling)
            {
                if (CanReactRaw() || Time.unscaledTime > _settleDeadline)
                {
                    _settling = false;
                    _idleWatchAt = Time.unscaledTime + 1.2f;
                    DoCleanIdle();
                }
            }

            // 看守：待机状态下她要是又跑掉了（看书/拿杯子/自己换动作），拉回来
            if (_idleHold && !_settling && _returnAt <= 0f && _verifyAt <= 0f &&
                Time.unscaledTime >= _idleWatchAt)
            {
                _idleWatchAt = Time.unscaledTime + 1f;

                // 待机期间持续收走手里/桌上的物件。
                // 冲咖啡那类协程在我们收走之后还会把杯子重新激活，
                // 只清一次没用，得每秒压一次。
                try { if (_uDeactivateOthers != null && _useObj != null) _uDeactivateOthers.Invoke(_useObj, null); }
                catch (Exception) { }

                string st = ReadStateName();
                if (st != null && st != IdleState)
                {
                    _idleMiss++;
                    if (_idleMiss >= 2)
                    {
                        // 淡入救不回来（比如她人在子状态机里），改用硬切
                        PlayIdleNow();
                        _lastNote = "硬切拉回待机（原本在 " + st + "）";
                    }
                    else
                    {
                        CrossFadeIdle();
                        _lastNote = "拉回待机（她原本在 " + st + "）";
                    }
                    _lastState = IdleState;
                    ChillBodyPlugin.Say(_lastNote);
                }
                else
                {
                    _idleMiss = 0;
                }
            }

            // 演出结束自动解冻（手动冻结的不动，待机保持的也不动）
            if (_thawAt > 0f && Time.unscaledTime >= _thawAt)
            {
                _thawAt = 0f;
                if (!_userFrozen && !_idleHold && _aiFrozen) SetAIUse(true);
            }

            // 待播：等她坐稳再演
            if (_pendingId >= 0)
            {
                if (Time.unscaledTime > _pendingDeadline)
                {
                    ChillBodyPlugin.Say("等太久了，放弃 " + _pendingLabel + " id:" + _pendingId);
                    _lastNote = "放弃(超时) " + _pendingLabel;
                    _pendingId = -1;
                }
                else if (CanReact())
                {
                    int id = _pendingId;
                    string label = _pendingLabel;
                    _pendingId = -1;
                    PlayNow(id, label);
                }
            }
        }

        // 拦住"能不能去某个位置"，返回 false 她就永远不会起身离椅。
        // 用反射拿 MethodInfo 手动打补丁，因为编译期引用不到游戏程序集。
        static void ApplyMovePatch(Type aiType)
        {
            if (_harmony != null || aiType == null) return;
            try
            {
                var target = AccessTools.Method(aiType, "CanMoveLocationTo");
                if (target == null)
                {
                    ChillBodyPlugin.Say("找不到 CanMoveLocationTo，禁止离椅不可用");
                    return;
                }
                var prefix = new HarmonyMethod(typeof(Runner).GetMethod("Prefix_CanMoveLocationTo",
                    BindingFlags.Static | BindingFlags.NonPublic));
                _harmony = new Harmony("com.liao.chillbody.move");
                _harmony.Patch(target, prefix: prefix);
                ChillBodyPlugin.Say("已挂 CanMoveLocationTo 前缀（禁止离椅=" + _blockMove + "）");
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("挂禁止离椅补丁失败: " + (e.InnerException ?? e).Message);
            }
        }

        static bool Prefix_CanMoveLocationTo(ref bool __result)
        {
            if (!_blockMove) return true;
            __result = false;
            return false;
        }

        static void ToggleBlockMove()
        {
            _blockMove = !_blockMove;
            _lastNote = _blockMove ? "接管模式：她不会离椅" : "放开：她会自己走动";
            ChillBodyPlugin.Say(_lastNote);
        }

        // 平滑淡入基础坐姿。硬切（Play）看着太跳，这里用 0.3 秒固定时长过渡。
        static void CrossFadeIdle()
        {
            if (_animator == null) { PlayIdleNow(); return; }
            try
            {
                _animator.CrossFadeInFixedTime(IdleState, _idleFade, 0);
            }
            catch (Exception)
            {
                PlayIdleNow();
                return;
            }
            // 关键：必须把 MotionType 归零。
            // 动画器里 Base001 -> BreakBase002 的过渡条件是 MotionType==2，
            // 旧值不清掉的话，一进待机就会被立刻转出去，看着就是"她不肯静坐"。
            try { _animator.SetInteger("MotionType", IdleId); }
            catch (Exception) { }
            // 残留的 trigger（WantTalk 挥手那类）也会把她从待机里拽出去，一并清掉
            try { if (_svcResetTriggers != null && _service != null) _svcResetTriggers.Invoke(_service, null); }
            catch (Exception) { }
        }

        // 直接切到基础坐姿，不动任何定时器（免得自己调自己）
        static void PlayIdleNow()
        {
            if (_service == null) return;
            try
            {
                if (_byImmediately != null) _byImmediately.Invoke(_service, new object[] { IdleId, true });
                else if (_animator != null) _animator.Play(IdleState, 0, 0f);
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("回待机失败: " + (e.InnerException ?? e).Message);
            }
        }

        // 一键进入干净状态：收走手里东西、归位家具、冻住 AI、淡入待机。
        static void DoCleanIdle()
        {
            if (_service == null) return;
            try { if (_uDeactivateAll != null && _useObj != null) _uDeactivateAll.Invoke(_useObj, null); }
            catch (Exception) { }
            try { if (_uTidyChair != null && _useObj != null) _uTidyChair.Invoke(_useObj, null); }
            catch (Exception) { }
            SetAIUse(false);
            CrossFadeIdle();
            _returnAt = 0f;
            _idleMiss = 0;
            _lastState = IdleState;
            _lastNote = "已进入干净待机（物件收走、家具归位）";
            ChillBodyPlugin.Say(_lastNote);
        }

        static void SetIdleHold(bool on)
        {
            _idleHold = on;
            _returnAt = 0f;
            if (on)
            {
                // 不硬切。等她真正可接管的那一刻再收拾，
                // 否则会在开场流程里插进去，人卡在半路、杯子黏手上。
                _settling = true;
                _settleDeadline = Time.unscaledTime + 25f;
                _lastNote = "等待可接管时机…";
                ChillBodyPlugin.Say(_lastNote + " 当前=" + (ReadStateName() ?? "?"));
            }
            else
            {
                _settling = false;
                SetAIUse(true);
                _lastNote = "待机保持已关闭";
                ChillBodyPlugin.Say(_lastNote);
            }
        }

        static void ToggleIdleHold() { SetIdleHold(!_idleHold); }

        static bool SetAIUse(bool use)        {
            if (_svcSetAIUse == null || _service == null) return false;
            try
            {
                _svcSetAIUse.Invoke(_service, new object[] { use });
                _aiFrozen = !use;
                _lastNote = use ? "AI 已放开（她会自己做决定）" : "AI 已冻结（她不会再自己走动）";
                ChillBodyPlugin.Say(_lastNote);
                return true;
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("SetHeroineAIUse 失败: " + (e.InnerException ?? e).Message);
                return false;
            }
        }

        static void ToggleFreeze()
        {
            _userFrozen = !_userFrozen;
            SetAIUse(!_userFrozen);
            if (!_userFrozen) _thawAt = 0f;
        }

        // 把她叫回椅子（游戏自己的"已入座"状态）
        static bool SitBack()
        {
            if (_aiSeated == null || _ai == null) return false;
            try
            {
                _aiSeated.Invoke(_ai, null);
                _lastNote = "已叫回椅子";
                ChillBodyPlugin.Say(_lastNote + " 当前=" + (ReadStateName() ?? "?"));
                return true;
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("SetHeroineSeatedStatus 失败: " + (e.InnerException ?? e).Message);
                return false;
            }
        }

        // 游戏窗口有焦点时生效，看着画面按就行
        static void HandleHotkeys()
        {
            try
            {
                if (Input.GetKeyDown(KeyCode.Insert)) _panel = !_panel;

                for (int i = 0; i < HotIds.Length; i++)
                {
                    if (Input.GetKeyDown(KeyCode.F1 + i))
                    {
                        PlayNow(HotIds[i], HotLabels[i]);
                        return;
                    }
                }
                if (Input.GetKeyDown(KeyCode.F7)) { ToggleBlockMove(); return; }
                if (Input.GetKeyDown(KeyCode.F8)) { ToggleFreeze(); return; }
                if (Input.GetKeyDown(KeyCode.F9)) { DoTidy(); return; }
                if (Input.GetKeyDown(KeyCode.F10)) { DoDrop(); return; }
                if (Input.GetKeyDown(KeyCode.F11))
                {
                    var d = Demos[_cursor % Demos.Length];
                    _cursor = (_cursor + 1) % Demos.Length;
                    if (d.Id < 0) PlayState(d.StateName, d.Emotion);
                    else PlayNow(d.Id, d.Emotion);
                }
            }
            catch (Exception) { }
        }

        static void FindService()
        {
            MonoBehaviour found = null;
            var heroineTypes = new List<string>();
            int total = 0;

            try
            {
                var all = UnityEngine.Object.FindObjectsOfType<MonoBehaviour>();
                total = all.Length;
                for (int i = 0; i < all.Length; i++)
                {
                    var mb = all[i];
                    if (mb == null) continue;
                    Type t = mb.GetType();
                    if (t.Name == "HeroineService")
                    {
                        found = mb;
                        break;
                    }
                    if (t.Name.IndexOf("Heroine", StringComparison.Ordinal) >= 0 && heroineTypes.Count < 15)
                        heroineTypes.Add(t.FullName);
                }
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("FindObjectsOfType 失败: " + e.GetType().Name + " " + e.Message);
            }

            if (found == null)
            {
                _status = "searching (mb=" + total + ")";
                if (Time.unscaledTime >= _nextFind)
                {
                    _nextFind = Time.unscaledTime + 15f;
                    ChillBodyPlugin.Say("找 HeroineService（mb=" + total + "）候选: " +
                        (heroineTypes.Count > 0 ? string.Join(" | ", heroineTypes.ToArray()) : "(无)"));
                }
                return;
            }

            _service = found;
            Type ft = found.GetType();
            var flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;

            _byImmediately = ft.GetMethod("ChangeHeroineAnimationImmediately", flags);
            _byInteger = ft.GetMethod("ChangeHeroineAnimationForInteger", flags);
            _byTrigger = ft.GetMethod("ChangeHeroineAnimationForTrigger", flags);
            _svcIsPossibleReaction = ft.GetMethod("IsPossibleClickHeroineReaction", flags);
            _svcIsMoving = ft.GetMethod("IsMovingLocation", flags);
            _svcIsLeaveChair = ft.GetMethod("IsLeaveChair", flags);
            _svcSetAIUse = ft.GetMethod("SetHeroineAIUse", flags);
            _svcResetTriggers = ft.GetMethod("ResetAllTrigger", flags);

            // 从 HeroineService 里掏出 HeroineAI 实例，拿它自己的"坐回椅子"接口
            _ai = null;
            _aiSeated = null;
            var sfields = ft.GetFields(flags);
            for (int i = 0; i < sfields.Length; i++)
            {
                if (sfields[i].FieldType.Name != "HeroineAI") continue;
                try { _ai = sfields[i].GetValue(_service) as MonoBehaviour; } catch (Exception) { }
                if (_ai != null) break;
            }
            if (_ai != null)
            {
                _aiSeated = _ai.GetType().GetMethod("SetHeroineSeatedStatus", flags);
                ApplyMovePatch(_ai.GetType());
            }

            _animator = null;
            _useObj = null;
            var fields = ft.GetFields(flags);
            for (int i = 0; i < fields.Length; i++)
            {
                var f = fields[i];
                if (_animator == null && typeof(Animator).IsAssignableFrom(f.FieldType))
                {
                    try { _animator = f.GetValue(_service) as Animator; } catch (Exception) { }
                }
                if (_useObj == null && f.FieldType.Name.IndexOf("UseObjectController", StringComparison.Ordinal) >= 0)
                {
                    try { _useObj = f.GetValue(_service) as MonoBehaviour; } catch (Exception) { }
                }
            }
            if (_animator == null)
            {
                try { _animator = found.GetComponentInChildren<Animator>(true); } catch (Exception) { }
            }

            _uTidyChair = null; _uTidyWindow = null; _uTidyPen = null; _uDeactivateAll = null; _uGreetingWave = null;
            if (_useObj != null)
            {
                var ut = _useObj.GetType();
                _uTidyChair = ut.GetMethod("ImmediateTidyingChairAnimation", flags);
                _uTidyWindow = ut.GetMethod("ImmediateTidyingWindowAnimation", flags);
                _uTidyPen = ut.GetMethod("ImmediateTidyingPenAnimation", flags);
                _uDeactivateAll = ut.GetMethod("DeactivateAllObject", flags);
                _uDeactivateOthers = ut.GetMethod("DeactivateOtherObjects", flags);
                _uGreetingWave = ut.GetMethod("PlayChairAnimationGreetingWave1", flags);
            }

            _animEnum = null;
            if (_byTrigger != null)
            {
                var ps = _byTrigger.GetParameters();
                if (ps.Length > 0 && ps[0].ParameterType.IsEnum) _animEnum = ps[0].ParameterType;
            }

            // 状态名哈希表：枚举名 + 控制器 layer0 全部状态名
            if (_hashToName.Count == 0)
            {
                var all = StateNames.All;
                for (int i = 0; i < all.Length; i++)
                {
                    if (string.IsNullOrEmpty(all[i])) continue;
                    int h = Animator.StringToHash(all[i]);
                    if (!_hashToName.ContainsKey(h)) _hashToName[h] = all[i];
                }
                if (_animEnum != null)
                {
                    var names = Enum.GetNames(_animEnum);
                    for (int i = 0; i < names.Length; i++)
                    {
                        int h = Animator.StringToHash(names[i]);
                        if (!_hashToName.ContainsKey(h)) _hashToName[h] = names[i];
                    }
                }
            }

            _status = "connected: " + found.gameObject.name;

            ChillBodyPlugin.Say("===== 找到女主服务 =====");
            ChillBodyPlugin.Say("ChangeHeroineAnimationImmediately: " + (_byImmediately != null ? "可用" : "缺失"));
            ChillBodyPlugin.Say("animator: " + (_animator != null ? "可用(" + _animator.name + ")" : "缺失"));
            ChillBodyPlugin.Say("useObjectController: " + (_useObj != null ? "可用(" + _useObj.GetType().Name + ")" : "缺失"));
            ChillBodyPlugin.Say("  TidyChair=" + (_uTidyChair != null) + " TidyWindow=" + (_uTidyWindow != null) +
                " TidyPen=" + (_uTidyPen != null) + " DeactivateAll=" + (_uDeactivateAll != null) +
                " GreetingWave=" + (_uGreetingWave != null));
            ChillBodyPlugin.Say("状态名表: " + _hashToName.Count + " 条");
            ChillBodyPlugin.Say("当前状态: " + (ReadStateName() ?? "?") + "  canReact=" + CanReact());

            // 进游戏就进待机：冻住 AI + 切基础坐姿
            if (_idleHold) SetIdleHold(true);
        }

        static void HandleRequest(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return;
            if (_service == null)
            {
                ChillBodyPlugin.Say("还没连上，丢弃 " + raw);
                return;
            }

            // 后缀可能叠加成 "xxx|now|drop"，必须从尾部循环剥，
            // 只判一次 EndsWith("|now") 会因为 |drop 在后面而永远判不到。
            bool now = false;
            bool drop = false;
            while (true)
            {
                if (raw.EndsWith("|drop", StringComparison.Ordinal)) { drop = true; raw = raw.Substring(0, raw.Length - 5); continue; }
                if (raw.EndsWith("|now", StringComparison.Ordinal)) { now = true; raw = raw.Substring(0, raw.Length - 4); continue; }
                break;
            }
            string name = raw;

            if (name == "sys:freeze") { _userFrozen = true; SetAIUse(false); return; }
            if (name == "sys:unfreeze") { _userFrozen = false; _thawAt = 0f; SetAIUse(true); return; }
            if (name == "sys:seat") { SitBack(); return; }
            if (name == "sys:idle-on") { SetIdleHold(true); return; }
            if (name == "sys:idle-off") { SetIdleHold(false); return; }
            if (name == "sys:clean") { _settling = false; _idleHold = true; DoCleanIdle(); return; }

            if (name.StartsWith("name:", StringComparison.Ordinal))
            {
                PlayByName(name.Substring(5));
                return;
            }

            for (int i = 0; i < Demos.Length; i++)
            {
                if (string.Equals(Demos[i].Emotion, name, StringComparison.OrdinalIgnoreCase))
                {
                    if (Demos[i].Id < 0) { PlayState(Demos[i].StateName, Demos[i].Emotion); return; }
                    QueueOrPlay(Demos[i].Id, Demos[i].Emotion, now, drop);
                    return;
                }
            }

            string s = name.StartsWith("id:", StringComparison.Ordinal) ? name.Substring(3) : name;
            int id;
            if (int.TryParse(s, out id))
            {
                QueueOrPlay(id, name, now, drop);
                return;
            }
            ChillBodyPlugin.Say("未知情绪: " + raw);
        }

        static void QueueOrPlay(int id, string label, bool now, bool drop)
        {
            if (now || CanReact())
            {
                PlayNow(id, label);
                return;
            }
            // 聊天场景：她已经不在椅子上，这个动作就没意义了，直接丢，
            // 免得几十秒后才冒出来，跟说话完全脱节。
            if (drop)
            {
                _lastNote = "跳过 " + label + "（当前不在坐姿 " + (ReadStateName() ?? "?") + "）";
                ChillBodyPlugin.Say(_lastNote);
                return;
            }
            _pendingId = id;
            _pendingLabel = label;
            _pendingDeadline = Time.unscaledTime + 25f;
            _lastNote = "排队等坐稳: " + label + "（当前 " + (ReadStateName() ?? "?") + "）";
            ChillBodyPlugin.Say(_lastNote);
        }

        // 按状态名直接播。用于枚举里没有、但状态机里确实存在的动作
        // （比如入睡 anim_break_sleep_sub_fall_start）。
        static void PlayState(string stateName, string label)
        {
            if (_animator == null || string.IsNullOrEmpty(stateName)) return;
            try
            {
                if (!_aiFrozen)
                {
                    SetAIUse(false);
                    if (!_idleHold) _thawAt = Time.unscaledTime + 3f;
                }
                _animator.Play(stateName, 0, 0f);

                _lastEmotion = label;
                _lastId = -1;
                _lastState = ReadStateName() ?? "?";
                _lastNote = "播放中 " + label + " " + stateName;
                _verifyId = -1;
                _verifyLabel = label;
                _verifyExpect = stateName;
                _verifyAt = Time.unscaledTime + 0.15f;
                if (_idleHold) _returnAt = Time.unscaledTime + 6f;
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("按状态名播放失败 " + stateName + ": " + (e.InnerException ?? e).Message);
            }
        }

        static void PlayNow(int id, string label)
        {
            string stateName = NameOf(id);
            try
            {
                // 只有她已经坐好时才冻结 + 归正椅子。
                // 她正走在半路时冻结会把人冻在半空，那样更糟。
                bool wasFrozen = _aiFrozen;
                bool seated = CanReact();
                if (seated)
                {
                    // 归椅子要在冻结前做：冻结后再调会把演出打断
                    if (!wasFrozen)
                    {
                        try { if (_uTidyChair != null && _useObj != null) _uTidyChair.Invoke(_useObj, null); }
                        catch (Exception) { }
                        SetAIUse(false);
                        // 待机保持时不能自动解冻，否则 AI 会立刻把画面抢走
                        if (!_idleHold) _thawAt = Time.unscaledTime + 3f;
                    }
                }

                if (_byImmediately != null)
                {
                    // 柔和起始：只做 CrossFade，绝不去设 MotionType。
                    // 设了 MotionType 会触发 Base001 -> 子状态机的过渡，
                    // 把 CrossFade 覆盖掉，人最后停在子状态机里出不来。
                    if (_softStart && _animator != null && !string.IsNullOrEmpty(stateName))
                    {
                        _animator.CrossFadeInFixedTime(stateName, _actFade, 0);
                    }
                    else
                    {
                        _byImmediately.Invoke(_service, new object[] { id, true });
                    }
                }
                else if (_byInteger != null)
                    _byInteger.Invoke(_service, new object[] { id });
                else if (_byTrigger != null && _animEnum != null)
                    _byTrigger.Invoke(_service, new object[] { Enum.ToObject(_animEnum, id) });
                else
                {
                    ChillBodyPlugin.Say("播放接口都不可用");
                    return;
                }

                _lastEmotion = label;
                _lastId = id;
                _lastState = ReadStateName() ?? "?";
                _lastNote = "播放中 " + label + " id:" + id;
                _verifyId = id;
                _verifyLabel = label;
                _verifyExpect = stateName ?? "";
                _verifyAt = Time.unscaledTime + 0.15f;
                // 兜底：万一下次回读没拿到 clip 长度，也不能永远停在这个动作上
                if (_idleHold && id != IdleId) _returnAt = Time.unscaledTime + 6f;
            }
            catch (Exception e)
            {
                Exception inner = e.InnerException ?? e;
                _lastNote = "播放失败 " + label + ": " + inner.Message;
                ChillBodyPlugin.Say(_lastNote);
                if (stateName != null) PlayByName(stateName);
            }
        }

        static void PlayByName(string name)
        {
            if (_animator == null)
            {
                ChillBodyPlugin.Say("没有 animator，无法按名字播 " + name);
                return;
            }
            try
            {
                _animator.Play(name, 0, 0f);
                _lastState = ReadStateName() ?? "?";
                _lastNote = "按名字播放 " + name + " -> " + _lastState;
                ChillBodyPlugin.Say(_lastNote);
            }
            catch (Exception e)
            {
                ChillBodyPlugin.Say("按名字播放 " + name + " 失败: " + e.Message);
            }
        }

        static string DoTidy()
        {
            if (_useObj == null) return "{\"ok\":false,\"error\":\"no useObjectController\"}";
            var done = new StringBuilder();
            done.Append("{\"ok\":true,\"did\":[");
            bool first = true;
            MethodInfo[] ms = new MethodInfo[] { _uTidyChair, _uTidyWindow, _uTidyPen };
            string[] nm = new string[] { "chair", "window", "pen" };
            for (int i = 0; i < ms.Length; i++)
            {
                if (ms[i] == null) continue;
                try
                {
                    ms[i].Invoke(_useObj, null);
                    if (!first) done.Append(",");
                    first = false;
                    done.Append("\"").Append(nm[i]).Append("\"");
                }
                catch (Exception e) { ChillBodyPlugin.Say("tidy " + nm[i] + " 失败: " + (e.InnerException ?? e).Message); }
            }
            done.Append("]}");
            _lastNote = "椅子/窗户/笔 已归位";
            ChillBodyPlugin.Say(_lastNote);
            return done.ToString();
        }

        static string DoDrop()
        {
            if (_uDeactivateAll == null) return "{\"ok\":false,\"error\":\"no DeactivateAllObject\"}";
            try
            {
                _uDeactivateAll.Invoke(_useObj, null);
                _lastNote = "手里物件已收走";
                ChillBodyPlugin.Say(_lastNote);
                return "{\"ok\":true}";
            }
            catch (Exception e)
            {
                return "{\"ok\":false,\"error\":\"" + Esc((e.InnerException ?? e).Message) + "\"}";
            }
        }

        static string DoWave()
        {
            if (_uGreetingWave == null) return "{\"ok\":false,\"error\":\"no PlayChairAnimationGreetingWave1\"}";
            try
            {
                _uGreetingWave.Invoke(_useObj, null);
                _lastNote = "游戏自带坐着挥手";
                ChillBodyPlugin.Say(_lastNote + " 当前=" + (ReadStateName() ?? "?"));
                return "{\"ok\":true,\"state\":\"" + Esc(ReadStateName() ?? "") + "\"}";
            }
            catch (Exception e)
            {
                return "{\"ok\":false,\"error\":\"" + Esc((e.InnerException ?? e).Message) + "\"}";
            }
        }

        static string NameOf(int id)
        {
            if (_animEnum == null) return null;
            try
            {
                if (Enum.IsDefined(_animEnum, id)) return Enum.GetName(_animEnum, id);
            }
            catch (Exception) { }
            return null;
        }

        static string ReadStateName()
        {
            if (_animator == null) return null;
            try
            {
                var si = _animator.GetCurrentAnimatorStateInfo(0);
                string nm;
                if (_hashToName.TryGetValue(si.shortNameHash, out nm)) return nm;
                return "#" + si.shortNameHash;
            }
            catch (Exception) { return null; }
        }

        void OnGUI()
        {
            var style = new GUIStyle(GUI.skin.label);
            style.fontSize = 15;
            style.normal.textColor = Color.yellow;

            GUI.Label(new Rect(16f, 16f, 900f, 24f), "[ChillBody] " + _status + "  :" + Port, style);
            GUI.Label(new Rect(16f, 42f, 900f, 24f), "state: " + _lastState, style);
            if (!string.IsNullOrEmpty(_lastNote))
                GUI.Label(new Rect(16f, 68f, 900f, 24f), _lastNote, style);
            if (_pendingId >= 0)
                GUI.Label(new Rect(16f, 94f, 900f, 24f), "排队中: " + _pendingLabel + " id:" + _pendingId, style);
            if (_idleHold)
                GUI.Label(new Rect(16f, 120f, 900f, 24f), _settling ? "等待可接管时机…" : "待机保持中：演完自动回坐姿", style);
            else if (_aiFrozen)
                GUI.Label(new Rect(16f, 120f, 900f, 24f), _userFrozen ? "AI 冻结中（常驻，F8 放开）" : "AI 冻结中（演出结束自动放开）", style);
            if (_blockMove)
                GUI.Label(new Rect(16f, 146f, 900f, 24f), "接管模式：不会离椅（F7 放开）", style);

            if (!_panel) return;

            // 右侧点播面板：鼠标点一下就能看，不用记热键
            float w = 168f, h = 22f, gap = 2f;
            float x = Screen.width - w - 12f;
            float y = 14f;
            GUI.Box(new Rect(x - 8f, y - 8f, w + 16f, (Demos.Length + 7) * (h + gap) + 34f), "");

            GUI.Label(new Rect(x, y, w, h), "点播（Insert 收起）", style);
            y += h + gap + 4f;

            for (int i = 0; i < Demos.Length; i++)
            {
                if (GUI.Button(new Rect(x, y, w, h), Demos[i].Emotion + "   " + (Demos[i].Id < 0 ? "★" : Demos[i].Id.ToString())))
                {
                    if (Demos[i].Id < 0) PlayState(Demos[i].StateName, Demos[i].Emotion);
                    else PlayNow(Demos[i].Id, Demos[i].Emotion);
                }
                y += h + gap;
            }

            y += 4f;
            float half = (w - 6f) * 0.5f;
            if (GUI.Button(new Rect(x, y, half, h), "归位 F9")) DoTidy();
            if (GUI.Button(new Rect(x + half + 6f, y, half, h), "收物 F10")) DoDrop();
            y += h + gap;
            if (GUI.Button(new Rect(x, y, half, h), _userFrozen ? "解冻 F8" : "冻结 F8")) ToggleFreeze();
            if (GUI.Button(new Rect(x + half + 6f, y, half, h), "叫回椅子")) SitBack();
            y += h + gap;
            if (GUI.Button(new Rect(x, y, w, h), _blockMove ? "接管模式：不离椅 F7" : "已放开走动 F7")) ToggleBlockMove();
            y += h + gap;
            if (GUI.Button(new Rect(x, y, w, h), _idleHold ? "待机保持：开" : "待机保持：关")) ToggleIdleHold();
            y += h + gap;
            if (GUI.Button(new Rect(x, y, w, h), "一键干净状态")) { _settling = false; _idleHold = true; DoCleanIdle(); }
        }
    }
}
