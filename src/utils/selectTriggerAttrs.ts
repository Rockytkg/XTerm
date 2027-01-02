// 外层容器负责布局，标签关联、键盘事件和无障碍属性属于实际触发按钮。
export function selectTriggerAttrs<T extends Record<string, unknown>>({
  class: _class,
  style: _style,
  ...attrs
}: T) {
  return attrs;
}
