-- 006_sheet_raw_crop.sql — 拍照留档扩展
-- 设备原始照片（无标注）与纸缘裁切拉正图（清纸/配准前），仅供复核溯源；旧数据为 NULL

ALTER TABLE sheets ADD COLUMN IF NOT EXISTS raw_key VARCHAR(255);
ALTER TABLE sheets ADD COLUMN IF NOT EXISTS crop_key VARCHAR(255);
