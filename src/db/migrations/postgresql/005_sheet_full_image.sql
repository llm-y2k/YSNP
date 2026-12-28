-- 005_sheet_full_image.sql — 答题卡完整照片
-- 拍照模式原图叠画纸张边界蓝框后落盘，仅供教师复核回看；旧数据为 NULL

ALTER TABLE sheets ADD COLUMN IF NOT EXISTS full_key VARCHAR(255);
