# [voxd patch] torchaudio 2.9 的 load() 依赖 torchcodec（Windows 没稳定轮子），
# 用 soundfile 顶替：返回 (channels, time) 的 float32 张量 + 采样率，接口一致。
import soundfile as sf
import torch as _torch
import torchaudio as _ta


def _load_audio_sf(path, *args, **kwargs):
    _data, _sr = sf.read(str(path), dtype='float32', always_2d=True)
    return _torch.from_numpy(np.ascontiguousarray(_data.T)), _sr


_ta.load = _load_audio_sf
