window.__ModuleLoader__.load({
	id: '@dsh-external/dsh-vision-bridge',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		const React = require('react');

		const API_ROUTE = '/_dsh/vision-bridge/api';

		/** Call the plugin's same-origin API. `action`: 'get' | 'set' | 'reset'. */
		async function api(action, payload) {
			const init = action === 'get'
				? { method: 'GET', credentials: 'same-origin' }
				: {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					credentials: 'same-origin',
					body: JSON.stringify({ action, ...(payload || {}) }),
				};
			const response = await fetch(API_ROUTE, init);
			let body = null;
			try { body = await response.json(); } catch { body = null; }
			if (!response.ok || !body || body.ok !== true) {
				const message = body && body.error && body.error.message ? body.error.message : `HTTP ${response.status}`;
				throw new Error(message);
			}
			return body.value;
		}

		const CSS = [
			'.vb-wrap{display:flex;flex-direction:column;gap:14px;max-width:620px;padding:4px 0 20px;color:var(--dsw-alias-label-primary,#23272f);font-size:13px}',
			'.vb-desc{font-size:13px;opacity:.75;line-height:1.6}',
			'.vb-row{display:flex;flex-direction:column;gap:5px}',
			'.vb-label{font-size:13px;font-weight:600}',
			'.vb-hint{font-size:12px;opacity:.6}',
			'.vb-input,.vb-textarea{width:100%;box-sizing:border-box;font-size:13px;padding:7px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#c8ccd4);background:var(--dsw-alias-bg-layer-2,#f4f6f8);color:inherit;outline:none}',
			'.vb-input:focus,.vb-textarea:focus{border-color:var(--dsw-alias-brand-primary,#3d6ef7)}',
			'.vb-toolbox{position:relative}',
			'.vb-suggest{position:absolute;z-index:30;left:0;right:0;top:calc(100% + 2px);max-height:240px;overflow-y:auto;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#c8ccd4);background:var(--dsw-alias-bg-layer-2,#ffffff);box-shadow:0 8px 24px rgba(0,0,0,.35)}',
			'.vb-suggest-item{padding:7px 10px;font-size:13px;cursor:pointer}',
			'.vb-suggest-item:hover,.vb-suggest-item.active{background:rgba(90,140,255,.25)}',
			'.vb-suggest-name{font-weight:600}',
			'.vb-suggest-desc{opacity:.6;font-size:12px;margin-top:2px;word-break:break-all}',
			'.vb-actions{display:flex;gap:10px;align-items:center}',
			'.vb-btn{font-size:13px;padding:7px 16px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2,#c8ccd4);background:var(--dsw-alias-bg-layer-2,#f4f6f8);color:inherit}',
			'.vb-btn:disabled{opacity:.5;cursor:default}',
			'.vb-btn.primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#3d6ef7));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}',
			'.vb-btn.primary:disabled{opacity:.5;cursor:default}',
			'.vb-check input{accent-color:var(--dsw-alias-brand-primary,#3d6ef7)}',
			'.vb-warn{color:var(--dsw-alias-state-error-primary,#e5484d)}',
			'.vb-ok{color:var(--dsw-alias-state-success-primary,#30a46c)}',
			'.vb-flash{font-size:12px;opacity:.85;min-height:16px}',
			'.vb-status{font-size:12px;opacity:.7;line-height:1.7}',
			'.vb-check{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}',
		].join('\n');

		function installStyles() {
			const id = '@dsh-external/dsh-vision-bridge/client';
			const existing = document.querySelector(`style[data-plugin-css="${id}"]`);
			if (existing !== null) return () => {};
			const style = document.createElement('style');
			style.dataset.plugin = '@dsh-external/dsh-vision-bridge';
			style.dataset.pluginCss = id;
			style.textContent = CSS;
			document.head.appendChild(style);
			return () => { style.remove(); };
		}

		function VisionBridgeSettings() {
			const [state, setState] = React.useState(null);
			const [draft, setDraft] = React.useState(null);
			const [query, setQuery] = React.useState('');
			const [showSuggest, setShowSuggest] = React.useState(false);
			const [activeIdx, setActiveIdx] = React.useState(0);
			const [busy, setBusy] = React.useState(false);
			const [flash, setFlash] = React.useState('');

			const refresh = React.useCallback((nextConfig) => {
				return api('get').then((snapshot) => {
					setState(snapshot);
					const cfg = nextConfig || snapshot.config;
					setDraft(cfg);
					setQuery(cfg.visionTool);
					return snapshot;
				});
			}, []);

			React.useEffect(() => {
				let alive = true;
				api('get')
					.then((snapshot) => {
						if (!alive) return;
						setState(snapshot);
						setDraft(snapshot.config);
						setQuery(snapshot.config.visionTool);
					})
					.catch((error) => {
						if (alive) setFlash('读取配置失败:' + String((error && error.message) || error));
					});
				return () => { alive = false; };
			}, []);

			if (!state || !draft) {
				return React.createElement('div', { className: 'vb-wrap' }, '视觉桥接设置加载中…');
			}

			const patch = (partial) => setDraft((d) => Object.assign({}, d, partial));

			const save = () => {
				setBusy(true);
				setFlash('');
				api('set', { patch: draft })
					.then((snapshot) => {
						setFlash('已保存');
						return refresh(snapshot.config);
					})
					.catch((error) => setFlash('保存失败:' + String((error && error.message) || error)))
					.finally(() => setBusy(false));
			};

			const reset = () => {
				setBusy(true);
				setFlash('');
				api('reset')
					.then((snapshot) => {
						setFlash('已恢复默认');
						return refresh(snapshot.config);
					})
					.catch((error) => setFlash('重置失败:' + String((error && error.message) || error)))
					.finally(() => setBusy(false));
			};

			const pickTool = (name) => {
				patch({ visionTool: name });
				setQuery(name);
				setShowSuggest(false);
				setActiveIdx(0);
			};

			const suggestions = (state.visionTools || [])
				.filter((item) => query && item.name.toLowerCase().indexOf(query.toLowerCase()) >= 0)
				.slice(0, 8);
			const resolved = state.resolvedTool;
			const currentModel = state.currentModel;
			const statusLines = [
				'当前 Shell:' + (state.platform === 'pwsh' ? 'PowerShell(Windows)' : 'bash(Linux / WSL)'),
				'已检测到 ' + (state.visionTools || []).length + ' 个视觉工具:' +
					((state.visionTools || []).map((t) => t.name).join('、') || '(无)'),
				'当前模型:' + (currentModel ? currentModel.provider + ' / ' + currentModel.model : '(无活跃会话)') +
					' — ' + (state.bridgeActive ? '已命中桥接名单' : '未命中桥接名单'),
				[
					'当前会话预设:' + (state.currentPreset || '(未知)') + ' — ',
					state.sessionExcluded
						? React.createElement('span', { className: 'vb-warn' }, '⚠ 命中排除名单,本会话图片会被拦截')
						: React.createElement('span', { className: 'vb-ok' }, '未命中排除名单,图片将正常桥接'),
				],
				'工具模糊匹配结果:' + (resolved ? resolved : '(未匹配,运行时回退 vision_* 或提示)'),
			];

			const row = (label, hint, children) =>
				React.createElement(
					'div',
					{ className: 'vb-row' },
					React.createElement('div', { className: 'vb-label' }, label),
					children,
					hint ? React.createElement('div', { className: 'vb-hint' }, hint) : null,
				);

			const splitTokens = (value) =>
				String(value || '').split(/[\s,;、，]+/).map((s) => s.trim()).filter(Boolean);

			return React.createElement(
				'div',
				{ className: 'vb-wrap' },
				React.createElement(
					'div',
					{ className: 'vb-desc' },
					'当会话使用不支持图片的模型(如 DeepSeek)时,不再弹出"当前模型不支持图片"拦截;' +
						'插件会把图片保存到工作区,并在你的消息中注入指令,让模型调用所选视觉工具(如 vision_glance)' +
						'分析图片后再回答——工具调用卡片和结果会正常显示在会话中。' +
						'配置持久化保存在 DSH 设置中。',
				),

				row(
					'启用视觉桥接',
					'关闭后恢复 DSH 原生行为(图片消息将被拦截)。',
					React.createElement(
						'label',
						{ className: 'vb-check' },
						React.createElement('input', {
							type: 'checkbox',
							checked: draft.enabled === true,
							onChange: (event) => patch({ enabled: event.target.checked }),
						}),
						'启用',
					),
				),

				row(
					'视觉工具(支持模糊输入)',
					'指定让模型调用的视觉工具;输入名称片段(如 glance / ground / detect)自动匹配,' +
						'运行时按当前 agent 实际可见的工具做模糊匹配,找不到时回退 vision_* 或给出提示。',
					React.createElement(
						'div',
						{ className: 'vb-toolbox' },
						React.createElement('input', {
							className: 'vb-input',
							value: query,
							placeholder: 'vision_glance',
							onFocus: () => { setShowSuggest(true); setActiveIdx(0); },
							onBlur: () => { setTimeout(() => setShowSuggest(false), 150); },
							onChange: (event) => {
								const value = event.target.value;
								setQuery(value);
								setShowSuggest(true);
								setActiveIdx(0);
								patch({ visionTool: value });
							},
							onKeyDown: (event) => {
								if (!showSuggest || suggestions.length === 0) return;
								if (event.key === 'ArrowDown') {
									event.preventDefault();
									setActiveIdx((i) => Math.min(i + 1, suggestions.length - 1));
								} else if (event.key === 'ArrowUp') {
									event.preventDefault();
									setActiveIdx((i) => Math.max(i - 1, 0));
								} else if (event.key === 'Enter' || event.key === 'Tab') {
									const item = suggestions[activeIdx];
									if (item) {
										event.preventDefault();
										pickTool(item.name);
									}
								} else if (event.key === 'Escape') {
									setShowSuggest(false);
								}
							},
						}),
						showSuggest && suggestions.length > 0
							? React.createElement(
									'div',
									{ className: 'vb-suggest' },
									suggestions.map((item, index) =>
										React.createElement(
											'div',
											{
												key: item.name,
												className: 'vb-suggest-item' + (index === activeIdx ? ' active' : ''),
												onMouseDown: (event) => { event.preventDefault(); pickTool(item.name); },
											},
											React.createElement('div', { className: 'vb-suggest-name' }, item.name),
											item.description
												? React.createElement('div', { className: 'vb-suggest-desc' }, item.description)
												: null,
										),
									),
								)
							: null,
					),
				),

				row(
					'自定义提问(可选)',
					'传给视觉工具的自定义指令(如"请详细描述图片内容并转写所有文字");留空使用工具默认行为。',
					React.createElement('textarea', {
						className: 'vb-textarea',
						rows: 2,
						value: draft.toolQuery || '',
						placeholder: '例如:请详细描述这张图片,包括所有可见文字、物体与布局细节',
						onChange: (event) => patch({ toolQuery: event.target.value }),
					}),
				),

				row(
					'需要桥接的模型',
					'逗号/空格分隔的 provider[:model] 模式,支持 * 通配。默认覆盖 DeepSeek 官方 provider;' +
						'例: deepseek-official* 、openrouter:deepseek/* 。',
					React.createElement('input', {
						className: 'vb-input',
						value: draft.bridgeModels || '',
						onChange: (event) => patch({ bridgeModels: event.target.value }),
					}),
				),

				row(
					'排除的会话预设(不桥接)',
					'勾选要排除的预设,可多选;命中预设的会话,图片不落盘、不分析,只会以"当前模型不支持图片"文案提示。' +
						'全部不勾选 = 所有会话都桥接;要完全恢复 DSH 原生拦截,请关闭总开关。' +
						'注意:准入补丁是进程级的,被排除的会话无法走原生错误横幅,只能以文本提示同一原因。',
					React.createElement('div', null, [
						React.createElement(
							'div',
							{ key: 'checks', style: { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 } },
							(state.presets && state.presets.length > 0 ? state.presets : []).map((preset) => {
								const tokens = splitTokens(draft.excludePresets);
								const checked = tokens.indexOf(preset.id) >= 0;
								return React.createElement(
									'label',
									{ key: preset.id, className: 'vb-check' },
									React.createElement('input', {
										type: 'checkbox',
										checked,
										onChange: () => {
											const nextTokens = checked
												? tokens.filter((t) => t !== preset.id)
												: tokens.concat([preset.id]);
											patch({ excludePresets: nextTokens.join(', ') });
										},
									}),
									preset.id + (preset.name && preset.name !== preset.id ? '（' + preset.name + '）' : ''),
								);
							}),
						),
React.createElement(
						'div',
						{ key: 'extrasWrap', className: 'vb-row' },
						React.createElement('div', { className: 'vb-label' }, '附加模式(可选)'),
						React.createElement('input', {
							key: 'extras',
							className: 'vb-input',
							value: (() => {
								const presetIds = (state.presets || []).map((p) => p.id);
								return splitTokens(draft.excludePresets)
									.filter((t) => presetIds.indexOf(t) < 0)
									.join(', ');
							})(),
							placeholder: '如 code*、analyst* 等通配模式',
							onChange: (event) => {
								const presetIds = (state.presets || []).map((p) => p.id);
								const checked = splitTokens(draft.excludePresets)
									.filter((t) => presetIds.indexOf(t) >= 0);
								const extras = splitTokens(event.target.value);
								patch({ excludePresets: checked.concat(extras).join(', ') });
							},
							}),
						)
					]),
				),

				React.createElement(
					'div',
					{ className: 'vb-actions' },
					React.createElement(
						'button',
						{ className: 'vb-btn primary', disabled: busy, onClick: save },
						busy ? '保存中…' : '保存',
					),
					React.createElement('button', { className: 'vb-btn', disabled: busy, onClick: reset }, '恢复默认'),
					React.createElement('div', { className: 'vb-flash' }, flash),
				),

				React.createElement(
					'div',
					{ className: 'vb-status' },
					statusLines.map((line, index) => React.createElement('div', { key: index }, line)),
				),
			);
		}

		exports.inject = ['slots'];
		exports.apply = function apply(ctx) {
			ctx.effect(installStyles, 'vision-bridge: styles');
			const slots = ctx.slots;
			slots.inject('settings.section', () => slots.register(
				{ name: 'settings.section', id: 'vision-bridge', order: 35, label: () => '视觉桥接' },
				() => React.createElement(VisionBridgeSettings),
			));
		};

		return module.exports;
	}
});
