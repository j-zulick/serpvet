# nli-scorer (support-20261110 / D5): CPU NLI cross-encoder for verify_citation support scoring.
# Model weights are baked in at build time; at runtime the service makes no outbound requests (HF offline).
# torch asks for setuptools and its own index has only an old one, so a current one is named here (CI checks it).
FROM python:3.12-slim
ARG NLI_MODEL=MoritzLaurer/DeBERTa-v3-base-mnli-fever-anli
ENV NLI_MODEL=${NLI_MODEL} HF_HOME=/opt/hf PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
# pip is removed once it has done its work, with the copy Python keeps in ensurepip: the base image's version has
# published flaws, and nothing uses it at run time.
RUN pip install --no-cache-dir torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir transformers==5.25.0 sentencepiece==0.2.3 protobuf==7.36.2 setuptools==84.2.1 \
 && pip uninstall -y --root-user-action=ignore pip && rm -r /usr/local/lib/python3.12/ensurepip
COPY nli_scorer.py test_nli_scorer.py /srv/
RUN python -c "from transformers import AutoTokenizer, AutoModelForSequenceClassification as M; import os; n=os.environ['NLI_MODEL']; AutoTokenizer.from_pretrained(n); M.from_pretrained(n)" \
 && python -m unittest /srv/test_nli_scorer.py && useradd -r -u 10001 nli && chmod -R a+rX /opt/hf /srv
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 OMP_NUM_THREADS=2
USER nli
WORKDIR /srv
EXPOSE 8795
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8795/healthz',timeout=4)"
CMD ["python", "nli_scorer.py", "serve", "--host", "0.0.0.0", "--port", "8795"]
