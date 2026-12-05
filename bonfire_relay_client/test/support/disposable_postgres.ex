defmodule Bonfire.RelayClient.Test.DisposablePostgres do
  @moduledoc false

  def allowed?(url) when is_binary(url) do
    case URI.new(url) do
      {:ok,
       %URI{
         scheme: scheme,
         host: "127.0.0.1",
         port: port,
         path: "/relay_client_test",
         query: nil,
         fragment: nil
       }}
      when scheme in ["ecto", "postgres", "postgresql"] and is_integer(port) and port > 0 and
             port <= 65_535 ->
        true

      _ ->
        false
    end
  end

  def allowed?(_), do: false

  def require!(url) do
    if allowed?(url),
      do: url,
      else: raise("RELAY_CLIENT_PG_URL must identify the disposable loopback relay_client_test database")
  end
end
