import { useGT } from "gt-react";

import {
  DEFAULT_HTML_RENDER_SCALE,
  HTML_RENDER_SCALE_CHOICES,
  useHtmlRenderScalePreference,
} from "../../lib/htmlRenderPreferences";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";

export function HtmlRenderScaleRow() {
  const gt = useGT();
  const [htmlRenderScale, setHtmlRenderScale] = useHtmlRenderScalePreference();

  return (
    <SettingsRow
      id="html-render-scale"
      title={gt("HTML visual scale")}
      description={gt("Scale text, charts, and diagrams in HTML visuals the agent renders.")}
      resetAction={
        htmlRenderScale !== DEFAULT_HTML_RENDER_SCALE ? (
          <SettingResetButton
            ariaLabel={gt("Reset HTML visual scale to default")}
            onClick={() => setHtmlRenderScale(DEFAULT_HTML_RENDER_SCALE)}
          />
        ) : null
      }
      control={
        <div className="w-full sm:w-40">
          <Select
            value={String(htmlRenderScale)}
            onValueChange={(value) => {
              const choice = HTML_RENDER_SCALE_CHOICES.find((scale) => String(scale) === value);
              setHtmlRenderScale(choice ?? DEFAULT_HTML_RENDER_SCALE);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full min-w-0"
              aria-label={gt("HTML visual scale")}
            >
              <SelectValue>
                {htmlRenderScale === "auto"
                  ? gt("Auto (default)")
                  : `${Math.round(htmlRenderScale * 100)}%`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="auto">{gt("Auto (default)")}</SelectItem>
              {HTML_RENDER_SCALE_CHOICES.map((scale) => (
                <SelectItem key={scale} value={String(scale)}>
                  {Math.round(scale * 100)}%
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}
