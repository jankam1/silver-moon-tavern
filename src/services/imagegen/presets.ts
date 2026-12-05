/**
 * 内置工作流预设。
 *
 * 用的是目前在用的那套 MOSS-Image 4 步加速配置，节点号与设置面板的默认值对齐：
 * - 节点 10：正面提示词（CLIPTextEncode）
 * - 节点 11：负面提示词
 * - 节点 7：SaveImage
 *
 * 玩家换成自己的工作流时，只需要改设置里的节点号，不用动代码。
 */

export const MOSS_PRESET_WORKFLOW = String.raw`{
  "1": {
    "class_type": "UNETLoader",
    "inputs": {
      "unet_name": "moss_image_sft_int8_convrot.safetensors",
      "weight_dtype": "default"
    },
    "_meta": {
      "title": "UNETLoader"
    }
  },
  "2": {
    "class_type": "CLIPLoader",
    "inputs": {
      "clip_name": "qwen3.5_9b_w4a8_gptq.safetensors",
      "type": "moss_image",
      "device": "default"
    },
    "_meta": {
      "title": "CLIPLoader"
    }
  },
  "3": {
    "class_type": "VAELoader",
    "inputs": {
      "vae_name": "flux2-vae_small.safetensors"
    },
    "_meta": {
      "title": "VAELoader"
    }
  },
  "4": {
    "class_type": "EmptyFlux2LatentImage",
    "inputs": {
      "width": 1024,
      "height": 1024,
      "batch_size": 1
    },
    "_meta": {
      "title": "EmptyFlux2LatentImage"
    }
  },
  "5": {
    "class_type": "KSampler",
    "inputs": {
      "seed": 0,
      "steps": 4,
      "cfg": 1,
      "sampler_name": "euler",
      "scheduler": "simple",
      "denoise": 1,
      "model": [
        "20",
        0
      ],
      "positive": [
        "10",
        0
      ],
      "negative": [
        "11",
        0
      ],
      "latent_image": [
        "4",
        0
      ]
    },
    "_meta": {
      "title": "KSampler"
    }
  },
  "6": {
    "class_type": "VAEDecode",
    "inputs": {
      "samples": [
        "5",
        0
      ],
      "vae": [
        "3",
        0
      ]
    },
    "_meta": {
      "title": "VAEDecode"
    }
  },
  "7": {
    "class_type": "SaveImage",
    "inputs": {
      "filename_prefix": "MOSS_4step",
      "images": [
        "6",
        0
      ]
    },
    "_meta": {
      "title": "SaveImage"
    }
  },
  "10": {
    "class_type": "CLIPTextEncode",
    "inputs": {
      "text": "a sunlit reading nook, linen armchair, stacks of old books, potted fern, warm afternoon light",
      "clip": [
        "2",
        0
      ]
    },
    "_meta": {
      "title": "正面提示词"
    }
  },
  "11": {
    "class_type": "CLIPTextEncode",
    "inputs": {
      "text": "blurry, low quality, watermark, text, deformed",
      "clip": [
        "2",
        0
      ]
    },
    "_meta": {
      "title": "负面提示词"
    }
  },
  "20": {
    "class_type": "LoraLoaderModelOnly",
    "inputs": {
      "model": [
        "1",
        0
      ],
      "lora_name": "moss_image_sft_4step_v2.0.safetensors",
      "strength_model": 1
    },
    "_meta": {
      "title": "4步加速LoRA"
    }
  }
}`
