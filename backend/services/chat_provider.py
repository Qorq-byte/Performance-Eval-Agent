"""将聊天的消息和增量统一到现有 OpenAI 格式。每个请求独立释放连接。"""
from types import SimpleNamespace

from backend.services.model_registry import Model


class ChatProvider:
    def __init__(self, spec: Model):
        self.spec = spec
        if spec.provider == "anthropic":
            from anthropic import Anthropic as Client
        else:
            from openai import OpenAI as Client
        self.client = Client(api_key=spec.api_key, base_url=spec.base_url, timeout=120, max_retries=0)
        self.chat = SimpleNamespace(completions=self)

    def close(self):
        self.client.close()

    def create(self, **kwargs):
        kwargs["model"] = self.spec.model_id
        if self.spec.provider != "anthropic":
            return self.client.chat.completions.create(**kwargs)
        messages = kwargs.pop("messages")
        kwargs["messages"] = [m for m in messages if m["role"] != "system"]
        system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
        if system:
            kwargs["system"] = system
        kwargs.pop("stream_options", None)
        if kwargs.pop("stream", False):
            return self._anthropic_stream(kwargs)
        result = self.client.messages.create(**kwargs)
        text = "".join(getattr(m, "text", "") for m in result.content)
        choice = SimpleNamespace(message=SimpleNamespace(content=text))
        return SimpleNamespace(choices=[choice], usage=self._usage(result))

    @staticmethod
    def _usage(message):
        used = message.usage
        return SimpleNamespace(prompt_tokens=used.input_tokens, completion_tokens=used.output_tokens,
                               total_tokens=used.input_tokens + used.output_tokens)

    def _anthropic_stream(self, kwargs):
        with self.client.messages.stream(**kwargs) as stream:
            for text in stream.text_stream:
                choice = SimpleNamespace(delta=SimpleNamespace(content=text))
                yield SimpleNamespace(choices=[choice], usage=None)
            yield SimpleNamespace(choices=[], usage=self._usage(stream.get_final_message()))
