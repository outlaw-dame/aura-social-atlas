# Run after applying the patch to the pinned ActivityPub source tree.
# Evaluate the actual changed clauses, not copied production logic. This is
# a narrow isolated test, not a full Bonfire compilation or network test.
ExUnit.start()

defmodule RelaySignerHarness.Actor do
  defstruct [:ap_id]
  def get_cached(ap_id: id) do
    case Process.get(:actor) do
      %__MODULE__{ap_id: ^id} = actor -> {:ok, actor}
      other -> other || {:error, :not_found}
    end
  end
end

defmodule RelaySignerHarness.JSON do
  def decode("exact"), do: {:ok, %{"actor" => "https://local.test/actor"}}
  def decode("other"), do: {:ok, %{"actor" => "https://local.test/other"}}
  def decode(_), do: {:error, :malformed}
end

source = System.fetch_env!("RELAY_PATCHED_PUBLISHER")
{:ok, ast} = Code.string_to_quoted(File.read!(source))
{:defmodule, _, [_, [do: {:__block__, _, forms}]]} = ast
strict = Enum.filter(forms, fn
  {:def, _, [{name, _, _}, _]} = form when name in [:publish_one, :publish_one_unsigned] ->
    Macro.to_string(form) =~ "relay_required_signer:"
  _ -> false
end)
if length(strict) != 2, do: raise("missing strict publisher clauses")
Module.create(RelaySignerHarness.Publisher, quote do
  alias RelaySignerHarness.Actor
  alias RelaySignerHarness.JSON, as: Jason
  unquote_splicing(strict)
  def publish_one(_), do: raise("ordinary publisher fallback reached")
  def publish_one_unsigned(_), do: raise("unsigned fallback reached")
  defp sign_and_publish_one(actor, _params), do: {:signed_path, actor.ap_id}
end, Macro.Env.location(__ENV__))

defmodule RelaySignerContractTest do
  use ExUnit.Case, async: true
  alias RelaySignerHarness.{Actor, Publisher}
  @signer "https://local.test/actor"
  test "only exact canonical actor and payload can reach signing" do
    Process.put(:actor, %Actor{ap_id: @signer})
    assert Publisher.publish_one(%{relay_required_signer: @signer, json: "exact"}) == {:signed_path, @signer}
    for json <- ["other", "bad", nil, %{}] do
      assert Publisher.publish_one(%{relay_required_signer: @signer, json: json}) == {:cancel, :relay_signer_unavailable}
    end
    Process.delete(:actor)
    assert Publisher.publish_one(%{relay_required_signer: @signer, json: "exact"}) == {:cancel, :relay_signer_unavailable}
  end
  test "direct unsigned entry cannot send a strict relay job" do
    assert Publisher.publish_one_unsigned(%{relay_required_signer: @signer}) == {:cancel, :relay_signature_required}
  end
end
