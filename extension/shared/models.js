// コミット固定の配布元と LFS ポインターの照合値。
export const MODELS = {
  '0.8B': {
    name: '0.8B',
    url: 'https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF/resolve/e10c327b7a7ce84ffc427cb4b09360b781429fda/plamo-3-translate-0.8b-Q4_K_M.gguf',
    size: 573126848,
    sha256: '70891ec70dc7ab4205745a38307867c2881b99239f20327927633abfe4bc9ec6',
  },
  '2B': {
    name: '2B',
    url: 'https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF/resolve/232fbd7916519edecddfdae0beae7e76fe70453f/plamo-3-translate-2b-Q4_K_M.gguf',
    size: 1807199392,
    sha256: 'f36d0813dd95573a852ab5d76e374c543632d9e292929e922bcdbf7e53b494e0',
  },
};

export const MODEL_CHUNK_SIZE = 512 * 1024;

export const modelFileLock = (name) => 'model-file:' + name;
